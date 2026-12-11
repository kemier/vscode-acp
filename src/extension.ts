// Polyfill: zod v4 references `navigator` as a global, but the VS Code
// extension host defines it as a read-only getter that throws
// PendingMigrationError. Override it with a writable value so zod can
// access navigator.userAgent without crashing. This must run before any
// module that transitively imports zod.
try {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  if (desc && desc.get && !desc.set) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'node' },
      writable: true,
      configurable: true,
    });
  } else if (typeof (globalThis as any).navigator === 'undefined') {
    (globalThis as any).navigator = { userAgent: 'node' };
  }
} catch {
  // If we can't override, try to define it directly
  try {
    (globalThis as any).navigator = { userAgent: 'node' };
  } catch {}
}

import * as vscode from 'vscode';

import { AgentManager } from './core/AgentManager';
import { ConnectionManager } from './core/ConnectionManager';
import { getAgentConfigs } from './config/AgentConfig';
import { SessionManager, SessionLoadCancelledError } from './core/SessionManager';
import { exportConversation } from './core/conversationExport';
import { readKiroTranscript } from './core/KiroTranscriptReader';
import { NESManager } from './core/NESManager';
import { NESInlineCompletionProvider } from './core/NESInlineCompletionProvider';
import { SessionHistoryStore } from './core/SessionHistoryStore';
import { TerminalOutputStore } from './core/TerminalOutputStore';
import { KiroSessionDiscovery } from './core/KiroSessionDiscovery';
import { SessionUpdateHandler } from './handlers/SessionUpdateHandler';
import { SharedMemoryProvider } from './core/memory/SharedMemoryProvider';
import { MemorySkillBridge } from './core/memory/MemorySkillBridge';
import { describeMemoryConfigSources, isMemoryConfigured, readMemorySettings } from './core/memory/MemoryConfig';
import { resolveMemoryAgentId } from './core/memory/MemoryAgentId';
import { SessionTreeProvider } from './ui/SessionTreeProvider';
import { StatusBarManager } from './ui/StatusBarManager';
import { ChatWebviewProvider } from './ui/ChatWebviewProvider';
import { VoiceMemoryStore } from './voice/VoiceMemory';
import { proposeMemoryUpdate } from './voice/VoiceMemoryOptimizer';
import { CorrectorConfig } from './voice/CorrectorClient';
import { buildVoiceDiagnosticsReport } from './voice/VoiceDiagnostics';
import { companionAvailable } from './voice/CompanionRecorder';
import { getAgentNames } from './config/AgentConfig';
import { fetchRegistry } from './config/RegistryClient';
import {
  log,
  logError,
  disposeChannels,
  getOutputChannel,
  getTrafficChannel,
  logStderr,
  getStructuredTraffic,
} from './utils/Logger';
import { initTelemetry, sendEvent } from './utils/TelemetryManager';
import { otelShutdown, otelCompactionStart } from './utils/OtelTrace';
import { CompactionHookWatcher } from './core/CompactionHookWatcher';
import { summarizeSession } from './core/SessionSummarizer';
import { readSessionSummarySettings } from './core/SessionSummaryConfig';

// Module-level reference so deactivate() can clean up even if
// context.subscriptions disposal was skipped (e.g. VSCode force-quit).
let _sessionManager: SessionManager | undefined;

/** Coalesce duplicate session open/restore progress toasts (double-click resume). */
const sessionOpenOperations = new Map<string, Promise<unknown>>();

function sessionOpenKey(agentName: string, sessionId: string): string {
  return `${agentName}\0${sessionId}`;
}

/** Dedupe key for connect+load restore — session id must not be part of the key
 * because connectToAgent creates a temp session and overwrites lastConnectedSessionId
 * mid-restore, which would defeat agent+session dedupe on the second click. */
function sessionConnectRestoreKey(agentName: string): string {
  return `connect-restore:\0${agentName}`;
}

function isConnectRestoreInFlight(agentName: string): boolean {
  return sessionOpenOperations.has(sessionConnectRestoreKey(agentName));
}

function clearSessionOpenInFlight(): void {
  sessionOpenOperations.clear();
}

/**
 * Run `task` once per dedupe key; concurrent callers await the same promise
 * and only one progress notification is shown. The map entry is reserved
 * synchronously so parallel connectAgent handlers cannot race.
 */
function joinOrRunSessionOpen<T>(dedupeKey: string, title: string, task: () => Thenable<T>): Promise<T> {
  const existing = sessionOpenOperations.get(dedupeKey);
  if (existing) {
    return existing as Promise<T>;
  }

  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const deferred = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  sessionOpenOperations.set(dedupeKey, deferred);

  void Promise.resolve(
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title,
        cancellable: false,
      },
      task,
    ),
  )
    .then(resolve, reject)
    .finally(() => {
      if (sessionOpenOperations.get(dedupeKey) === deferred) {
        sessionOpenOperations.delete(dedupeKey);
      }
    });

  return deferred;
}

function isSessionLoadCancelledError(e: unknown): boolean {
  return e instanceof SessionLoadCancelledError || (e as { name?: string })?.name === 'SessionLoadCancelledError';
}

export function activate(context: vscode.ExtensionContext): void {
  log('ACP Client extension activating...');

  // Move to secondary sidebar (right side) on first install
  const movedKey = 'acp.movedToSecondarySidebar';
  if (!context.globalState.get(movedKey)) {
    vscode.commands.executeCommand('workbench.action.moveActivityBarEntryToSecondarySideBar', 'acp-client');
    vscode.commands.executeCommand('workbench.action.alignPanelCenter');
    context.globalState.update(movedKey, true);
  }

  // --- Telemetry ---
  const telemetryReporter = initTelemetry();
  context.subscriptions.push(telemetryReporter);

  // --- Core services ---
  const sessionUpdateHandler = new SessionUpdateHandler();
  const agentManager = new AgentManager();
  // Interleave agent stderr into the ACP Traffic channel so it sits
  // alongside the JSON-RPC frames. Stderr already shows up in `ACP Client`,
  // but having it in `ACP Traffic` is what you usually want when debugging
  // a crashing or misbehaving agent.
  agentManager.on('agent-stderr', ({ agentId, line }) => {
    const inst = agentManager.getAgent(agentId);
    logStderr(inst?.name ?? agentId, line);
  });
  const connectionManager = new ConnectionManager(sessionUpdateHandler);
  const sessionManager = new SessionManager(agentManager, connectionManager, sessionUpdateHandler);
  _sessionManager = sessionManager;

  const compactionHookWatcherEnabled = vscode.workspace
    .getConfiguration('acp')
    .get<boolean>('compaction.hookWatcher', true);
  let compactionHookWatcher: CompactionHookWatcher | undefined;
  if (compactionHookWatcherEnabled) {
    compactionHookWatcher = new CompactionHookWatcher(
      () => sessionManager.getOpenSessions(),
      () => sessionManager.getActiveSessionId(),
      (sessionId, event) => {
        log(
          `[COMPACT-HOOK] preCompact → session=${sessionId.slice(0, 8)} ` +
            `trigger=${event.trigger ?? 'n/a'} usage=${event.context_usage_percent ?? 'n/a'}%`,
        );
        // Graph node for the compaction itself: stats now, summary text arrives
        // later via the webview compactionCompleted message (otelCompactionEnd).
        otelCompactionStart(sessionId, {
          'compact.trigger': String(event.trigger ?? 'unknown'),
          ...(event.context_usage_percent != null
            ? { 'compact.context_usage_percent': String(event.context_usage_percent) }
            : {}),
          ...(event.messages_to_compact != null
            ? { 'compact.messages_to_compact': String(event.messages_to_compact) }
            : {}),
        });
        sessionManager.onContextCompacted(sessionId);
      },
      (event) => {
        log(
          `[COMPACT-HOOK] preCompact logged but no matching Cursor session ` +
            `(conversation=${event.conversation_id ?? 'n/a'})`,
        );
      },
    );
    compactionHookWatcher.start();
    context.subscriptions.push({ dispose: () => compactionHookWatcher?.stop() });
  }

  // --- NES (Next Edit Suggestions) ---
  // NES is an experimental ACP feature. codex-acp does NOT currently support
  // it; NESManager.start() will log a warning and return false in that case.
  const nesManager = new NESManager();

  // Persistent client-side session-history cache (used as the tier-2 tree
  // source for agents that support session/load or session/resume but not
  // session/list).
  const historyStore = new SessionHistoryStore(context.workspaceState);
  sessionManager.setHistoryStore(historyStore);

  // --- Shared memory (TencentDB Agent Memory, Model B) ---
  // team_id shared across agents; agent_id mapped per ACP agent type.
  const memoryProvider = new SharedMemoryProvider(sessionUpdateHandler, {
    get: () =>
      context.workspaceState.get<Record<string, { injectedIds: string[]; injectedSkillIds: string[] }>>(
        'acp.memory.l1State',
      ),
    update: (value) => {
      context.workspaceState.update('acp.memory.l1State', value);
    },
    delete: () => {
      context.workspaceState.update('acp.memory.l1State', undefined);
    },
  });
  sessionManager.setMemoryProvider(memoryProvider);
  const skillBridge = new MemorySkillBridge();
  // Hand every spawned agent the bridge URL and its memory agent id. This lets an
  // agent read memory-only skills (the ones injected as <available_skills>) through a
  // normal structured tool call — e.g. a native manage_skills tool — instead of the raw
  // quote-heavy curl the injected footer describes. That curl is fragile on models
  // whose tool calls are recovered from prose rather than sent as structured
  // tool_calls, where a malformed call silently ends the turn with no answer.
  // An agent that reads these under other names maps them in its acp.agents `env`,
  // e.g. "MYAGENT_MEMORY_BRIDGE_URL": "${env:ACP_MEMORY_BRIDGE_URL}".
  agentManager.setAgentEnvProvider((agentName): Record<string, string> => {
    const baseUrl = skillBridge.baseUrl;
    if (!baseUrl) {
      return {};
    }
    const settings = readMemorySettings();
    if (!isMemoryConfigured(settings)) {
      return {};
    }
    try {
      return {
        ACP_MEMORY_BRIDGE_URL: baseUrl,
        ACP_MEMORY_AGENT_ID: resolveMemoryAgentId(agentName, settings.agentIdMap),
      };
    } catch {
      // Unresolvable agent name — fall back to no bridge rather than a wrong id.
      return {};
    }
  });
  if (isMemoryConfigured(readMemorySettings())) {
    void skillBridge.start().then(() => {
      memoryProvider.setSkillBridgeBaseUrl(skillBridge.baseUrl);
    });
  }
  context.subscriptions.push({ dispose: () => skillBridge.stop() });
  context.subscriptions.push({ dispose: () => memoryProvider.dispose() });
  {
    const logMemoryStatus = (reason: string): string => {
      const mem = readMemorySettings();
      const summary = isMemoryConfigured(mem)
        ? `enabled endpoint=${mem.endpoint} team=${mem.teamId} service=${mem.serviceId} ` +
          `user=${mem.userId} recall=${mem.recallMaxResults}`
        : 'idle — acp.memory.* not fully configured (recall/capture disabled)';
      log(`SharedMemoryProvider [${reason}]: ${summary}`);
      for (const line of describeMemoryConfigSources()) {
        log(`SharedMemoryProvider [${reason}]:   ${line}`);
      }
      return summary;
    };
    logMemoryStatus('activate');
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('acp.memory')) {
          logMemoryStatus('settings changed');
          if (isMemoryConfigured(readMemorySettings())) {
            void skillBridge.start().then(() => {
              memoryProvider.setSkillBridgeBaseUrl(skillBridge.baseUrl);
            });
          }
        }
      }),
    );
    context.subscriptions.push(
      vscode.commands.registerCommand('acp.showMemoryStatus', () => {
        const summary = logMemoryStatus('command');
        getOutputChannel().show(true);
        vscode.window.showInformationMessage(`ACP shared memory: ${summary}`);
      }),
    );
  }

  // --- Kiro session discovery ---
  // Reads ~/.kiro/sessions/ to surface CLI-spawned sessions in the tree.
  // Kiro CLI does not implement ACP session/list, so without this the only
  // sessions visible are those created from within VS Code.
  const kiroDiscovery = new KiroSessionDiscovery();
  if (kiroDiscovery.isAvailable()) {
    log(`KiroSessionDiscovery: using Kiro home at ${kiroDiscovery.getKiroHome()}`);
  }
  context.subscriptions.push({ dispose: () => kiroDiscovery.removeAllListeners() });
  context.subscriptions.push({ dispose: () => historyStore.dispose() });

  // Seed the last-connected agent from the history store so the webview can
  // offer "Resume <agent>" on the very first restart. Only the
  // SessionHistoryStore is used because it is workspace-scoped (filters
  // by cwd). Global on-disk sessions belong to other workspaces and
  // should not seed the resume button on a new project.
  //
  // Also validate any existing workspaceState value — if the stored
  // session does not exist in the history store for this workspace,
  // clear it so a stale value from another workspace doesn't show a
  // bogus "Resume" button.
  if (!context.workspaceState.get('acp.lastConnectedAgent')) {
    const agentNames = getAgentNames();
    let best: { agent: string; sessionId: string; lastActiveAt: string } | undefined;

    // 1. History store
    for (const name of agentNames) {
      const entries = historyStore.list(name);
      if (entries.length > 0) {
        const top = entries[0];
        if (!best || (top.lastActiveAt || '') > best.lastActiveAt) {
          best = { agent: name, sessionId: top.sessionId, lastActiveAt: top.lastActiveAt || '' };
        }
      }
    }

    if (best) {
      context.workspaceState.update('acp.lastConnectedAgent', best.agent);
      context.workspaceState.update('acp.lastConnectedAgentDisplay', best.agent);
      context.workspaceState.update('acp.lastConnectedSessionId', best.sessionId);
      log(`Seeded last agent from disk: ${best.agent} (session ${best.sessionId})`);
    } else {
      log('No sessions found in history for seeding');
    }
  } else {
    // Validate the existing workspaceState value — make sure the stored
    // agent has at least one session in the history store for THIS workspace.
    // If not, clear it (stale value from old seeding or another workspace).
    const storedAgent = context.workspaceState.get<string>('acp.lastConnectedAgent');
    let hasHistory = false;
    if (storedAgent) {
      for (const name of getAgentNames()) {
        if (historyStore.list(name).length > 0) {
          hasHistory = true;
          break;
        }
      }
    }
    if (!hasHistory) {
      log(`Clearing stale lastConnectedAgent '${storedAgent}' — no sessions in history for this workspace`);
      context.workspaceState.update('acp.lastConnectedAgent', undefined);
      context.workspaceState.update('acp.lastConnectedAgentDisplay', undefined);
      context.workspaceState.update('acp.lastConnectedSessionId', undefined);
    }
  }

  // --- UI ---
  const workspaceCwd = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const sessionTreeProvider = new SessionTreeProvider(
    sessionManager,
    historyStore,
    workspaceCwd,
    context.extensionUri,
    kiroDiscovery,
  );
  const treeView = vscode.window.createTreeView('acp-sessions', {
    treeDataProvider: sessionTreeProvider,
  });

  // Persists oversize @terminal output to a file (instead of inlining tens of
  // thousands of chars into the prompt) and reaps stale files so they don't
  // accumulate across sessions. Created once; the preview+pointer is injected
  // into the terminal resource block at prompt-build time.
  const terminalOutputStore = new TerminalOutputStore(context.globalStorageUri.fsPath);
  terminalOutputStore.reapStale(); // clean up on activation

  const chatWebviewProvider = new ChatWebviewProvider(
    context.extensionUri,
    sessionManager,
    sessionUpdateHandler,
    context.workspaceState,
    terminalOutputStore,
  );
  const chatViewRegistration = vscode.window.registerWebviewViewProvider(
    ChatWebviewProvider.viewType,
    chatWebviewProvider,
    { webviewOptions: { retainContextWhenHidden: true } },
  );

  const statusBarManager = new StatusBarManager(sessionManager);

  // --- NES Inline Completion Provider ---
  // Registers with VS Code's inline completion API. NESManager.start()
  // is called when an agent connects; if the agent doesn't support NES,
  // it logs a warning and no-op.
  const nesProvider = new NESInlineCompletionProvider(nesManager);
  const nesRegistration = vscode.languages.registerInlineCompletionItemProvider({ scheme: 'file' }, nesProvider);
  const nesAcceptCmd = vscode.commands.registerCommand('acp.nesAccept', (id: string) => {
    nesManager.accept(id);
  });
  const nesRejectCmd = vscode.commands.registerCommand('acp.nesReject', (id: string) => {
    nesManager.reject(id, 'rejected');
  });

  // Start NES when an agent connects (if supported)
  sessionManager.on('active-session-changed', () => {
    const session = sessionManager.getActiveSession();
    if (session) {
      const connInfo = connectionManager.getConnection(session.agentId);
      if (connInfo) {
        void nesManager.start(connInfo.connection);
      }
    } else {
      nesProvider.reset();
      nesManager.stop();
    }
  });

  // Notify chat webview when active session changes
  sessionManager.on('active-session-changed', () => {
    // Persist the last connected agent so the webview can offer "Resume"
    // on the next restart (workspaceState survives across restarts).
    const session = sessionManager.getActiveSession();
    if (session) {
      context.workspaceState.update('acp.lastConnectedAgent', session.agentName);
      context.workspaceState.update('acp.lastConnectedAgentDisplay', session.agentDisplayName || session.agentName);
      // Do not persist the temp session id created by connectToAgent mid-restore —
      // that id change breaks resume dedupe and re-seeds the webview with a
      // different sessionId before loadSession finishes.
      const skipSessionIdPersist =
        isConnectRestoreInFlight(session.agentName) || sessionManager.isLoading(session.sessionId);
      if (!skipSessionIdPersist) {
        context.workspaceState.update('acp.lastConnectedSessionId', session.sessionId);
      }
    }
    chatWebviewProvider.notifyActiveSessionChanged();
  });

  // Clear chat when new conversation is started
  sessionManager.on('clear-chat', () => {
    chatWebviewProvider.clearChat(false);
  });

  // Forward mode/model changes to webview
  sessionManager.on('mode-changed', (_sessionId: string, _modeId: string) => {
    const session = sessionManager.getActiveSession();
    if (session?.modes) {
      chatWebviewProvider.notifyModesUpdate(session.modes);
    }
  });

  sessionManager.on('model-changed', (_sessionId: string, _modelId: string) => {
    const session = sessionManager.getActiveSession();
    if (session?.models) {
      chatWebviewProvider.notifyModelsUpdate(session.models);
    }
  });

  // Forward config-option changes to webview (covers model, mode, thought_level, etc.)
  sessionManager.on('config-options-changed', (_sessionId: string, _options: any) => {
    const session = sessionManager.getActiveSession();
    if (session?.configOptions) {
      chatWebviewProvider.notifyConfigOptionsUpdate(session.configOptions);
    }
  });

  // Forward _kiro.dev/metadata notifications to webview (Kiro CLI context usage %, effort)
  sessionManager.on('kiro-metadata', (params: any) => {
    chatWebviewProvider.notifyKiroMetadata(params);
  });

  // Forward _kiro.dev/subagent/list_update to webview (Kiro CLI subagent crew live status)
  sessionManager.on('kiro-subagent-list-update', (params: any) => {
    chatWebviewProvider.notifyKiroSubagentListUpdate(params);
  });

  // Forward Kiro slash-command catalog updates (merged into availableCommands)
  sessionManager.on('available-commands-changed', (sessionId: string, commands: any) => {
    if (sessionId !== sessionManager.getActiveSessionId()) {
      return;
    }
    chatWebviewProvider.notifyAvailableCommands(commands);
  });

  // Forward _kiro.dev/compaction/status (context compaction progress)
  sessionManager.on('kiro-compaction-status', (params: any) => {
    chatWebviewProvider.notifyKiroCompactionStatus(params);
  });

  // Forward _kiro.dev/clear/status (session history clear progress)
  sessionManager.on('kiro-clear-status', (params: any) => {
    chatWebviewProvider.notifyKiroClearStatus(params);
  });

  // Forward _kiro.dev/goal/status (Kiro CLI goal lifecycle)
  sessionManager.on('kiro-goal-status', (params: any) => {
    chatWebviewProvider.notifyKiroGoalStatus(params);
  });

  // Forward _session/terminate (subagent session ended)
  sessionManager.on('session-terminate', (params: any) => {
    chatWebviewProvider.notifySessionTerminate(params);
  });

  // Cursor ACP extensions (cursor/task subagents, todos, ask/plan)
  sessionManager.on('cursor-task', (params: any) => {
    chatWebviewProvider.notifyCursorTask(params);
  });
  sessionManager.on('cursor-update-todos', (params: any) => {
    chatWebviewProvider.notifyCursorUpdateTodos(params);
  });
  sessionManager.on('cursor-generate-image', (params: any) => {
    chatWebviewProvider.notifyCursorGenerateImage(params);
  });
  /**
   * One implementation for every agent question.
   *
   * Tries the chat panel first, so the question sits with the conversation that
   * raised it and the answer stays in the transcript. Falls back to a QuickPick
   * when the panel cannot ask (not opened yet) — an ugly question beats one the
   * agent waits on forever.
   *
   * `params` is cursor/ask_question's shape, which `_acp/ask_question` reuses
   * verbatim, so cursor and every agent that sends it land here without translation.
   */
  const askUserQuestion = async (params: any, respond: (result: any) => void): Promise<void> => {
    try {
      const questions: any[] = Array.isArray(params?.questions) ? params.questions : [];
      if (questions.length === 0) {
        respond({ outcome: { outcome: 'skipped', reason: 'no questions supplied' } });
        return;
      }
      const inChat = await chatWebviewProvider.askQuestion({
        title: params?.title,
        questions,
      });
      if (inChat) {
        respond({ outcome: inChat });
        return;
      }
      // Fallback: one QuickPick per question.
      const answers: Array<{ questionId: string; selectedOptionIds: string[] }> = [];
      for (const q of questions) {
        const options: Array<{ id: string; label: string }> = Array.isArray(q?.options) ? q.options : [];
        const items = options.map((o) => ({ label: o.label || o.id, id: o.id }));
        if (items.length === 0) {
          continue;
        }
        const picked = await vscode.window.showQuickPick(items, {
          title: params?.title || 'Agent question',
          placeHolder: q.prompt || 'Select an option',
          canPickMany: !!q.allowMultiple,
          ignoreFocusOut: true,
        });
        if (!picked) {
          respond({ outcome: { outcome: 'cancelled' } });
          return;
        }
        const selected = Array.isArray(picked) ? picked : [picked];
        answers.push({
          questionId: String(q.id),
          selectedOptionIds: selected.map((s: any) => String(s.id)),
        });
      }
      respond({ outcome: { outcome: 'answered', answers } });
    } catch (e: any) {
      respond({ outcome: { outcome: 'skipped', reason: e?.message || 'ask_question failed' } });
    }
  };
  // Elicitations reach the chat by the same route. Registered on the class because
  // connections are per-agent while the panel is a singleton.
  ConnectionManager.askInChat = (p) => chatWebviewProvider.askQuestion(p);
  sessionManager.on('agent-ask-question', askUserQuestion);
  sessionManager.on('cursor-ask-question', askUserQuestion);
  /**
   * Plan approval. Adapter-neutral: cursor/create_plan is the only producer today,
   * but the handler reads only generic fields.
   *
   * This used to be a modal showing "name: overview" and nothing else. The
   * request's required `plan` field — the markdown body describing the whole plan —
   * was read by nothing, so the user approved a plan they could not see, and the
   * plan never entered the transcript even when accepted. `phases` was dropped the
   * same way, flattening a grouped plan.
   *
   * Now the plan is rendered in the chat FIRST and the decision is asked in-chat,
   * reusing askQuestion: it persists to the transcript, survives a resume, and
   * already falls back to a QuickPick when the panel cannot ask. The modal is kept
   * for the no-webview case, and now carries the plan body rather than just a name.
   */
  sessionManager.on('cursor-create-plan', async (params: any, respond: (result: any) => void) => {
    try {
      const name = params?.name ? String(params.name) : 'Plan';
      const overview = params?.overview ? String(params.overview) : '';
      const planBody = params?.plan ? String(params.plan) : '';

      // Show what is being approved before asking. Deliberately before the
      // question so the plan is on screen when the buttons appear.
      chatWebviewProvider.notifyPlanProposal(params);

      const answer = await chatWebviewProvider.askQuestion({
        title: name,
        questions: [
          {
            id: 'plan-approval',
            prompt: overview ? `Approve this plan? ${overview}` : 'Approve this plan?',
            options: [
              { id: 'accept', label: 'Accept' },
              { id: 'reject', label: 'Reject' },
            ],
          },
        ],
      });

      let decision: 'accept' | 'reject' | 'cancel' = 'cancel';
      if (answer && answer.outcome === 'answered') {
        const picked = answer.answers?.[0]?.selectedOptionIds?.[0];
        decision = picked === 'accept' ? 'accept' : picked === 'reject' ? 'reject' : 'cancel';
      } else if (answer === null) {
        // No webview to ask in. Fall back to the modal, but include the plan body
        // so the decision is still informed; modals are plain text, so a long plan
        // is trimmed rather than allowed to overflow the dialog.
        const detail = planBody || overview;
        const trimmed = detail.length > 1200 ? `${detail.slice(0, 1200)}\n…` : detail;
        const choice = await vscode.window.showInformationMessage(
          `Approve plan: ${name}?`,
          { modal: true, detail: trimmed || undefined },
          'Accept',
          'Reject',
        );
        decision = choice === 'Accept' ? 'accept' : choice === 'Reject' ? 'reject' : 'cancel';
      }

      if (decision === 'accept') {
        // planUri is deliberately omitted. It is optional in the protocol and we
        // have no document to point at — the plan lives in the transcript, not on
        // disk. Returning a synthesised URI would be a claim we cannot honour.
        respond({ outcome: { outcome: 'accepted' } });
        chatWebviewProvider.notifyCursorCreatePlan(params);
      } else if (decision === 'reject') {
        respond({ outcome: { outcome: 'rejected', reason: 'User rejected' } });
      } else {
        respond({ outcome: { outcome: 'cancelled' } });
      }
    } catch {
      respond({ outcome: { outcome: 'cancelled' } });
    }
  });

  // Session-load replay state — drive the webview overlay.
  sessionManager.on('session-load-start', () => {
    chatWebviewProvider.notifyLoadSessionStart();
  });
  sessionManager.on('session-load-end', (sessionId: string, agentName: string, ok: boolean) => {
    chatWebviewProvider.notifyLoadSessionEnd(ok);
    if (ok) {
      context.workspaceState.update('acp.lastConnectedSessionId', sessionId);
      // The loadSession response carries modes/models/configOptions for the
      // restored session. Re-send the state so the pickers pick them up
      // (the original `active-session-changed` was emitted before the RPC
      // resolved, when those fields were still null).
      chatWebviewProvider.notifyActiveSessionChanged();
    }
  });

  // Session metadata (title) update — forward to chat banner.
  sessionManager.on('session-info-changed', (sessionId: string, update: any) => {
    if (sessionId !== sessionManager.getActiveSessionId()) {
      return;
    }
    chatWebviewProvider.notifySessionInfoUpdate(update?.title);
  });

  // --- Commands ---

  // Shared restore path: connect to `restoreAgent` and load `restoreSessionId`
  // (ACP session/load, falling back to resume/connect). Used by the connectAgent
  // command and by the startup auto-resume below; joinOrRunSessionOpen dedupes
  // parallel triggers (double click, auto-resume + click) so a session cannot
  // be restored twice.
  const restoreAgentSession = async (
    restoreAgent: string,
    restoreSessionId: string,
  ): Promise<void> => {
    try {
      await joinOrRunSessionOpen(
        sessionConnectRestoreKey(restoreAgent),
        `Restoring ${restoreAgent} session...`,
        async () => {
          const currentAgent = sessionManager.getActiveAgentName();
          if (currentAgent && currentAgent !== restoreAgent) {
            sessionManager.cancelInFlightSessionLoads();
            clearSessionOpenInFlight();
          }
          sessionManager.cancelInFlightSessionLoadsUnless(restoreAgent, restoreSessionId);
          if (currentAgent && currentAgent !== restoreAgent && chatWebviewProvider.hasChatContent) {
            const choice = await vscode.window.showWarningMessage(
              `Switch to ${restoreAgent}? This will disconnect ${currentAgent} and clear the chat history.`,
              'Switch Agent',
              'Cancel',
            );
            if (choice !== 'Switch Agent') {
              throw new Error('Connect cancelled');
            }
            chatWebviewProvider.clearChat(false);
          }
          // Spawn/connect the agent process only — do NOT create a throwaway
          // session via connectToAgent. That temp session fires
          // active-session-changed, re-seeds lastConnectedSessionId, and can
          // cancel the real session/load on a second resume click.
          await sessionManager.ensureConnected(restoreAgent);
          const caps = sessionManager.getCachedCapabilities(restoreAgent);
          if (caps?.load) {
            try {
              await sessionManager.loadSession(restoreAgent, restoreSessionId);
            } catch (e: any) {
              if (isSessionLoadCancelledError(e)) {
                return;
              }
              log(`Failed to restore session ${restoreSessionId}: ${e?.message || e}`);
            }
          } else if (caps?.resume) {
            await sessionManager.resumeSession(restoreAgent, restoreSessionId);
          } else {
            await sessionManager.connectToAgent(restoreAgent);
          }
        },
      );
    } catch (e: any) {
      if (isSessionLoadCancelledError(e) || e?.message === 'Connect cancelled') {
        return;
      }
      logError('Failed to connect to agent', e);
      vscode.window.showErrorMessage(`Failed to connect: ${e.message}`);
    }
  };

  // Connect to Agent (primary action — inline icon in tree or pick from list)
  const connectAgentCmd = vscode.commands.registerCommand(
    'acp.connectAgent',
    async (agentNameOrItem?: string | any) => {
      // Handle tree item object or string
      let agentName: string | undefined;
      let sessionId: string | undefined;
      if (typeof agentNameOrItem === 'string') {
        agentName = agentNameOrItem;
      } else if (agentNameOrItem?.agentName) {
        agentName = agentNameOrItem.agentName;
        // Restored-session reconnect: the webview passes both agentName
        // and sessionId so we can load the previous session after connecting.
        if (typeof agentNameOrItem.sessionId === 'string' && agentNameOrItem.sessionId.length > 0) {
          sessionId = agentNameOrItem.sessionId;
        }
      }

      // Resume path: agent + session are known — dedupe before any await so
      // parallel webview executeCommand handlers cannot each spawn a toast.
      if (agentName && !sessionId) {
        sessionId = context.workspaceState.get<string>('acp.lastConnectedSessionId') || undefined;
      }
      if (agentName && sessionId) {
        await restoreAgentSession(agentName, sessionId);
        return;
      }

      if (!agentName) {
        const agentNames = getAgentNames();
        if (agentNames.length === 0) {
          vscode.window.showWarningMessage('No ACP agents configured. Add agents in Settings > ACP > Agents.');
          return;
        }
        agentName = await vscode.window.showQuickPick(agentNames, {
          placeHolder: 'Select an agent to connect',
          title: 'Connect to Agent',
        });
        if (!agentName) {
          return;
        }
      }

      // If switching agents and there's chat content, confirm
      const currentAgent = sessionManager.getActiveAgentName();
      if (currentAgent && currentAgent !== agentName) {
        sessionManager.cancelInFlightSessionLoads();
        clearSessionOpenInFlight();
      }
      if (sessionId) {
        sessionManager.cancelInFlightSessionLoadsUnless(agentName!, sessionId);
      }
      if (currentAgent && currentAgent !== agentName && chatWebviewProvider.hasChatContent) {
        const choice = await vscode.window.showWarningMessage(
          `Switch to ${agentName}? This will disconnect ${currentAgent} and clear the chat history.`,
          'Switch Agent',
          'Cancel',
        );
        if (choice !== 'Switch Agent') {
          return;
        }
        chatWebviewProvider.clearChat(false);
      }

      try {
        const runConnect = async (): Promise<void> => {
          await sessionManager.connectToAgent(agentName!);
        };

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Connecting to ${agentName}...`,
            cancellable: false,
          },
          runConnect,
        );
      } catch (e: any) {
        logError('Failed to connect to agent', e);
        vscode.window.showErrorMessage(`Failed to connect: ${e.message}`);
      }
    },
  );

  // Startup auto-resume: reuse the previous ACP session instead of minting a
  // new one. A new session id means a new claude sid downstream, which forces
  // a full strata prefill on the first prompt after an editor restart. Opt out
  // with acp.session.autoResumeOnStartup=false. The notification's escape
  // cancels the in-flight load and starts a fresh conversation instead.
  void (async () => {
    const autoResume = vscode.workspace
      .getConfiguration('acp')
      .get<boolean>('session.autoResumeOnStartup', true);
    if (!autoResume) {
      return;
    }
    const agentName = context.workspaceState.get<string>('acp.lastConnectedAgent');
    const sessionId = context.workspaceState.get<string>('acp.lastConnectedSessionId');
    if (!agentName || !sessionId) {
      return;
    }
    const caps = sessionManager.getCachedCapabilities(agentName);
    if (!caps?.load && !caps?.resume) {
      return;
    }
    log(`Auto-resuming ${agentName} session ${sessionId} on startup`);
    void restoreAgentSession(agentName, sessionId);
    const choice = await vscode.window.showInformationMessage(
      `Resuming last ${agentName} session…`,
      'Start new conversation',
    );
    if (choice === 'Start new conversation') {
      sessionManager.cancelInFlightSessionLoads();
      await vscode.commands.executeCommand('acp.newConversation');
    }
  })();

  // New Conversation (disconnect + clear chat + reconnect same agent)
  const newConversationCmd = vscode.commands.registerCommand('acp.newConversation', async () => {
    // If multiple agents are configured, offer a choice: new session with
    // the current agent, or switch to a different agent.
    const agentNames = getAgentNames();
    if (agentNames.length > 1) {
      const activeSession = sessionManager.getActiveSession();
      // Use agentName (config key, e.g. "codex") for filtering — agentNames
      // are config keys, not display names. Using agentDisplayName here would
      // fail to filter out the current agent ("Codex CLI" !== "codex").
      const currentAgentKey = activeSession?.agentName;
      const currentAgent = activeSession?.agentDisplayName || currentAgentKey;
      const otherAgents = agentNames.filter((n) => n !== currentAgentKey);
      const items: (vscode.QuickPickItem & { action?: 'same' | 'switch'; agentName?: string })[] = [];
      if (currentAgent) {
        items.push({
          label: `$(add) New ${currentAgent} Session`,
          description: 'Start fresh with the same agent',
          action: 'same',
        });
      }
      for (const name of otherAgents) {
        items.push({
          label: `$(plug) Switch to ${name}`,
          description: 'New session with a different agent',
          action: 'switch',
          agentName: name,
        });
      }
      const choice = await vscode.window.showQuickPick(items, {
        placeHolder: 'Start a new session',
        title: 'New Session',
      });
      if (!choice) {
        return;
      }
      if (choice.action === 'switch' && choice.agentName) {
        // Switch to a different agent — disconnect current, connect new
        if (activeSession && chatWebviewProvider.hasChatContent) {
          const confirm = await vscode.window.showWarningMessage(
            `Switch to ${choice.agentName}? This will disconnect ${currentAgent} and clear the chat history.`,
            'Switch Agent',
            'Cancel',
          );
          if (confirm !== 'Switch Agent') {
            return;
          }
        }
        sessionManager.cancelInFlightSessionLoads();
        clearSessionOpenInFlight();
        chatWebviewProvider.clearChat(false);
        try {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Connecting to ${choice.agentName}...`,
              cancellable: false,
            },
            async () => {
              await sessionManager.connectToAgent(choice.agentName!);
            },
          );
        } catch (e: any) {
          logError('Failed to connect to agent', e);
          vscode.window.showErrorMessage(`Failed to connect: ${e.message}`);
        }
        return;
      }
      // action === 'same' — fall through to the normal newConversation logic below
    }

    const activeSession = sessionManager.getActiveSession();
    if (!activeSession) {
      // No active agent — connect to the last-used agent WITHOUT
      // restoring the previous session (this is a "new conversation").
      const lastAgent = context.workspaceState.get<string>('acp.lastConnectedAgent');
      if (lastAgent) {
        // Clear lastConnectedSessionId so connect/restore paths don't auto-load
        // the previous conversation. Do NOT restore the old id in finally —
        // that overwrote the new session id written by active-session-changed
        // and made "+" look like it was still on the old Claude session.
        context.workspaceState.update('acp.lastConnectedSessionId', undefined);
        sessionManager.cancelInFlightSessionLoads();
        clearSessionOpenInFlight();
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Starting new conversation with ${lastAgent}...`,
            cancellable: false,
          },
          async () => {
            chatWebviewProvider.clearChat(false);
            await sessionManager.connectToAgent(lastAgent);
          },
        );
      } else {
        // No last agent — fall back to the agent picker.
        await vscode.commands.executeCommand('acp.connectAgent');
      }
      return;
    }

    // Confirm if there's existing chat content
    if (chatWebviewProvider.hasChatContent) {
      const choice = await vscode.window.showWarningMessage(
        'Start a new conversation? This will clear the current chat history.',
        'New Conversation',
        'Cancel',
      );
      if (choice !== 'New Conversation') {
        return;
      }
    }

    try {
      sessionManager.cancelInFlightSessionLoads();
      clearSessionOpenInFlight();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Starting new conversation with ${activeSession.agentDisplayName}...`,
          cancellable: false,
        },
        async () => {
          // Suppress intermediate active-session-changed(null) during
          // disconnect+reconnect — otherwise the webview briefly shows
          // "🔄 Resume <agent>" before the new session is ready.
          chatWebviewProvider.suppressWebviewUpdates = true;
          try {
            await sessionManager.newConversation();
          } finally {
            chatWebviewProvider.suppressWebviewUpdates = false;
            chatWebviewProvider.notifyActiveSessionChanged();
          }
        },
      );
    } catch (e: any) {
      logError('Failed to start new conversation', e);
      vscode.window.showErrorMessage(`Failed to start new conversation: ${e.message}`);
    }
  });

  // Disconnect Agent
  const disconnectAgentCmd = vscode.commands.registerCommand('acp.disconnectAgent', async (item?: any) => {
    const agentName = item?.agentName || sessionManager.getActiveAgentName();
    if (!agentName) {
      vscode.window.showInformationMessage('No agent connected.');
      return;
    }
    await sessionManager.disconnectAgent(agentName);
    vscode.window.showInformationMessage(`Disconnected from ${agentName}.`);
  });

  // Open Chat
  const openChatCmd = vscode.commands.registerCommand('acp.openChat', () => {
    vscode.commands.executeCommand('acp-chat.focus');
  });

  // Send Prompt (from keybinding — just focus chat)
  const sendPromptCmd = vscode.commands.registerCommand('acp.sendPrompt', async () => {
    vscode.commands.executeCommand('acp-chat.focus');
  });

  // Cancel Turn
  const cancelTurnCmd = vscode.commands.registerCommand('acp.cancelTurn', async () => {
    const activeId = sessionManager.getActiveSessionId();
    if (activeId) {
      try {
        await sessionManager.cancelTurn(activeId);
      } catch (e) {
        logError('Cancel failed', e);
      }
    }
  });

  // Toggle Follow Agent — when on, the editor auto-opens whichever file the
  // agent's tool calls advertise via `locations`. Mirrors Zed's `dev::Follow`
  // / `workspace.follow(CollaboratorId::Agent)` (zed-industries/zed::
  // crates/agent_ui/src/conversation_view/thread_view.rs).
  const toggleFollowAgentCmd = vscode.commands.registerCommand('acp.toggleFollowAgent', () => {
    chatWebviewProvider.toggleFollow();
  });

  // Restart Agent
  const restartAgentCmd = vscode.commands.registerCommand('acp.restartAgent', async () => {
    const activeSession = sessionManager.getActiveSession();
    if (!activeSession) {
      return;
    }

    const agentName = activeSession.agentName;
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Restarting ${activeSession.agentDisplayName}...`,
          cancellable: false,
        },
        async () => {
          await sessionManager.disconnectAgent(agentName);
          await sessionManager.connectToAgent(agentName);
        },
      );
      vscode.window.showInformationMessage(`Restarted ${agentName}`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to restart: ${e.message}`);
    }
  });

  // Show Log
  const showLogCmd = vscode.commands.registerCommand('acp.showLog', () => {
    sendEvent('command/showLog');
    getOutputChannel().show();
  });

  // Show Traffic
  const showTrafficCmd = vscode.commands.registerCommand('acp.showTraffic', () => {
    sendEvent('command/showTraffic');
    getTrafficChannel().show();
  });

  // Export the structured in-memory traffic ring buffer to a JSON file.
  // Mirrors Zed's `serialize_observed_messages` in
  // `crates/acp_tools/src/acp_tools.rs`. Useful for bug reports — captures
  // the last ~2000 frames in parsed form (incl. request↔response method
  // matching and stderr lines).
  const exportTrafficCmd = vscode.commands.registerCommand('acp.exportTraffic', async () => {
    sendEvent('command/exportTraffic');
    const entries = getStructuredTraffic();
    if (entries.length === 0) {
      vscode.window.showInformationMessage('ACP: traffic ring buffer is empty — nothing to export.');
      return;
    }
    const defaultName = `acp-traffic-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    const defaultUri = vscode.workspace.workspaceFolders?.[0]?.uri
      ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, defaultName)
      : vscode.Uri.file(defaultName);
    const target = await vscode.window.showSaveDialog({
      defaultUri,
      filters: { JSON: ['json'] },
      saveLabel: 'Export ACP Traffic',
      title: 'Export ACP Protocol Traffic',
    });
    if (!target) {
      return;
    }
    try {
      const json = JSON.stringify(entries, null, 2);
      await vscode.workspace.fs.writeFile(target, Buffer.from(json, 'utf8'));
      vscode.window.showInformationMessage(`ACP traffic exported (${entries.length} entries) → ${target.fsPath}`);
    } catch (e: any) {
      logError('exportTraffic: write failed', e);
      vscode.window.showErrorMessage(`ACP export failed: ${e.message}`);
    }
  });

  // Voice Input Diagnostics: one-page report (capture routing, companion, STT probe).
  const voiceDiagnosticsCmd = vscode.commands.registerCommand('acp.voiceDiagnostics', async () => {
    sendEvent('command/voiceDiagnostics');
    let report: string;
    try {
      report = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ACP: probing voice input…',
          cancellable: false,
        },
        () => buildVoiceDiagnosticsReport(),
      );
    } catch (e: any) {
      logError('voiceDiagnostics failed', e);
      vscode.window.showErrorMessage(`ACP voice diagnostics failed: ${e?.message ?? e}`);
      return;
    }
    log(`[voice] diagnostics\n${report}`);
    const doc = await vscode.workspace.openTextDocument({
      content: report + '\n',
      language: 'plaintext',
    });
    await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });

    const buttons: string[] = [];
    if (await companionAvailable()) {
      buttons.push('Test Local Microphone');
    }
    buttons.push('Copy');
    const choice = await vscode.window.showInformationMessage(
      'ACP Voice Input Diagnostics — see the opened report.',
      ...buttons,
    );
    if (choice === 'Copy') {
      await vscode.env.clipboard.writeText(report + '\n');
    } else if (choice === 'Test Local Microphone') {
      try {
        await vscode.commands.executeCommand('acpLocalCapture.testMicrophone');
      } catch (e: any) {
        vscode.window.showErrorMessage(
          `ACP Local Capture: Test Local Microphone failed — ${e?.message ?? e}`,
        );
      }
    }
  });

  // Retry the last take the STT backend refused. The Whisper deployment goes
  // away intermittently (Ray Serve answers 200 with DeploymentUnavailableError);
  // the audio is kept on disk so a dictation is never lost to that.
  const retryVoiceTakeCmd = vscode.commands.registerCommand('acp.retryLastVoiceTake', async () => {
    sendEvent('command/retryLastVoiceTake');
    await chatWebviewProvider.retryLastVoiceTake();
  });

  // Review Voice Memory (Phase 3 "thinker", arXiv:2607.26410): propose bounded
  // edits to voice-memory.md from collected dictation feedback, show a diff,
  // and apply only on explicit user accept — the human is the acceptance gate.
  const reviewVoiceMemoryCmd = vscode.commands.registerCommand('acp.reviewVoiceMemory', async () => {
    sendEvent('command/reviewVoiceMemory');
    const cfg = vscode.workspace.getConfiguration('acp.voice');
    const correctorCfg: CorrectorConfig = {
      enabled: cfg.get<boolean>('corrector.enabled', false),
      endpoint: cfg.get<string>('corrector.endpoint', 'http://127.0.0.1:11434/v1/chat/completions'),
      model: cfg.get<string>('corrector.model', 'qwen2.5:7b'),
      apiKey: cfg.get<string>('corrector.apiKey', ''),
      timeoutMs: cfg.get<number>('corrector.timeoutMs', 15000),
      minConfidence: cfg.get<number>('corrector.minConfidence', 0.8),
    };
    const store = new VoiceMemoryStore(cfg.get<string>('memoryFile', ''));
    const feedback = await store.readFeedback();
    if (feedback.length === 0) {
      vscode.window.showInformationMessage(
        'ACP: no voice feedback collected yet — dictate, edit the transcript if needed, and send. Then run this again.',
      );
      return;
    }
    const current = await store.loadMemory();
    let proposal: string;
    try {
      proposal = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `ACP: reviewing ${feedback.length} voice feedback entries…`,
          cancellable: false,
        },
        () => proposeMemoryUpdate(current, feedback, correctorCfg),
      );
    } catch (e: any) {
      logError('reviewVoiceMemory: proposal failed', e);
      const aborted = e?.name === 'AbortError' || /aborted/i.test(e?.message ?? '');
      vscode.window.showErrorMessage(
        aborted
          ? 'ACP voice memory review timed out — the local model is likely busy (memory service?). Try again when it is idle.'
          : `ACP voice memory review failed: ${e.message}`,
      );
      return;
    }
    if (proposal.trim() === current.trim()) {
      vscode.window.showInformationMessage('ACP: voice memory is already optimal — no changes proposed.');
      await store.clearFeedback();
      return;
    }
    // Human gate: diff current ↔ proposed, then ask.
    const proposedUri = vscode.Uri.parse(
      `untitled:${store.memoryPath}.proposed`,
    );
    const doc = await vscode.workspace.openTextDocument(proposedUri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(proposedUri, new vscode.Position(0, 0), proposal);
    await vscode.workspace.applyEdit(edit);
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.file(store.memoryPath),
      doc.uri,
      'Voice Memory: current ↔ proposed',
    );
    const choice = await vscode.window.showInformationMessage(
      `Apply voice memory update? (${feedback.length} feedback entries reviewed)`,
      { modal: true },
      'Apply',
    );
    // Close the untitled proposal without saving.
    await Promise.resolve(
      vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor'),
    ).catch(() => undefined);
    if (choice === 'Apply') {
      await store.saveMemory(proposal.endsWith('\n') ? proposal : proposal + '\n');
      await store.clearFeedback();
      vscode.window.showInformationMessage(`ACP: voice memory updated → ${store.memoryPath}`);
    }
  });

  // Set Mode
  const setModeCmd = vscode.commands.registerCommand('acp.setMode', async (modeId?: string) => {
    const activeId = sessionManager.getActiveSessionId();
    if (!activeId) {
      return;
    }

    if (!modeId) {
      modeId =
        (await vscode.window.showInputBox({
          placeHolder: 'Enter mode ID (e.g., "plan", "code")',
          title: 'Set Agent Mode',
        })) || undefined;
    }
    if (modeId) {
      try {
        await sessionManager.setMode(activeId, modeId);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Failed to set mode: ${e.message}`);
      }
    }
  });

  // Set Model
  const setModelCmd = vscode.commands.registerCommand('acp.setModel', async (modelId?: string) => {
    const activeId = sessionManager.getActiveSessionId();
    if (!activeId) {
      return;
    }

    if (!modelId) {
      modelId =
        (await vscode.window.showInputBox({
          placeHolder: 'Enter model ID',
          title: 'Set Agent Model',
        })) || undefined;
    }
    if (modelId) {
      try {
        await sessionManager.setModel(activeId, modelId);
      } catch (e: any) {
        vscode.window.showErrorMessage(`Failed to set model: ${e.message}`);
      }
    }
  });

  // Refresh Agents tree
  const refreshAgentsCmd = vscode.commands.registerCommand('acp.refreshAgents', () => {
    sessionTreeProvider.refresh();
  });

  // Refresh sessions for an agent (or all agents). Invalidates the cached
  // session-list state so the next expansion re-runs `session/list`.
  const refreshSessionsCmd = vscode.commands.registerCommand('acp.refreshSessions', (arg?: any) => {
    const agentName = typeof arg === 'string' ? arg : arg?.agentName;
    sessionTreeProvider.invalidate(agentName);
    // Also refresh Kiro disk discovery cache so newly-created CLI sessions appear.
    kiroDiscovery.refresh();
  });

  // Open (load or resume) a previously-existing session.
  const openSessionCmd = vscode.commands.registerCommand('acp.openSession', async (arg?: any) => {
    const agentName: string | undefined = arg?.agentName;
    const sessionId: string | undefined = arg?.sessionId;
    if (!agentName || !sessionId) {
      vscode.window.showErrorMessage('Open Session: missing agentName/sessionId.');
      return;
    }

    // No-op if it is already the active session (join an in-flight load instead).
    if (sessionManager.getActiveSessionId() === sessionId) {
      if (sessionManager.hasInFlightSessionLoadFor(agentName, sessionId)) {
        await joinOrRunSessionOpen(sessionOpenKey(agentName, sessionId), `Loading session…`, async () => {
          await sessionManager.loadSession(agentName, sessionId);
        });
      }
      vscode.commands.executeCommand('acp-chat.focus');
      return;
    }

    // Confirm if there's existing chat content with a different active session.
    if (chatWebviewProvider.hasChatContent) {
      const choice = await vscode.window.showWarningMessage(
        'Open a different session? This will replace the current chat history.',
        'Open Session',
        'Cancel',
      );
      if (choice !== 'Open Session') {
        return;
      }
    }

    try {
      await vscode.commands.executeCommand('acp-chat.focus');
      sessionManager.cancelInFlightSessionLoadsUnless(agentName, sessionId);
      // Decide load vs resume based on capabilities. Prefer load (replays
      // history) for the richer experience.
      const caps = sessionManager.getCachedCapabilities(agentName);
      if (caps?.load) {
        await joinOrRunSessionOpen(sessionOpenKey(agentName, sessionId), `Loading session…`, async () => {
          await sessionManager.loadSession(agentName, sessionId);
        });
      } else if (caps?.resume) {
        await sessionManager.resumeSession(agentName, sessionId);
        vscode.window.showInformationMessage('Resumed session (history not replayed).');
      } else {
        vscode.window.showErrorMessage(`Agent "${agentName}" does not support loading or resuming sessions.`);
      }
    } catch (e: any) {
      if (isSessionLoadCancelledError(e)) {
        return;
      }
      logError('Failed to open session', e);
      // Stringify error data properly — e.data can be an object like
      // {details: "thread xxx already has an active writer"}, which would
      // otherwise show as "[object Object]".
      const errDataStr =
        typeof e?.data === 'string'
          ? e.data
          : e?.data && typeof e?.data === 'object'
            ? JSON.stringify(e.data)
            : e?.data
              ? String(e.data)
              : '';
      const errDetail = errDataStr ? `${e?.message || 'Error'}: ${errDataStr}` : e?.message || 'Unknown error';
      const combinedMsg = `${e?.message || ''} ${errDataStr}`;

      // Kiro enforces a single owner per session: a terminal `kiro-cli chat`
      // (or another VS Code window) already holds this session, and its ACP
      // server refuses a session/load from this process. Show a clear,
      // actionable message instead of the raw "Internal error" toast, and
      // offer to open a fresh session in this window instead.
      const activeInAnother = /active in another process \(PID (\d+)\)/i.exec(combinedMsg);
      if (activeInAnother) {
        const pid = activeInAnother[1];
        const choice = await vscode.window.showErrorMessage(
          `Session is already open in another process (PID ${pid}) — close it there, or start a fresh session here.`,
          'Start New Session Here',
        );
        if (choice === 'Start New Session Here') {
          try {
            await vscode.commands.executeCommand('acp.newConversation');
          } catch (innerErr: any) {
            vscode.window.showErrorMessage(`Failed to start new session: ${innerErr?.message || innerErr}`);
          }
        }
        return;
      }

      // Codex: thread is actively streaming (has an active writer). The
      // session can't be loaded until the current turn finishes. Show a
      // clear message and offer to retry.
      const activeWriter = /already has an active writer/i.exec(combinedMsg);
      if (activeWriter) {
        const choice = await vscode.window.showErrorMessage(
          `Session is actively streaming. Wait for the current turn to finish, then retry.`,
          'Retry Now',
          'Start New Session',
        );
        if (choice === 'Retry Now') {
          try {
            await vscode.commands.executeCommand('acp.openSession', { sessionId, agentName });
          } catch (innerErr: any) {
            vscode.window.showErrorMessage(`Retry failed: ${innerErr?.message || innerErr}`);
          }
        } else if (choice === 'Start New Session') {
          try {
            await vscode.commands.executeCommand('acp.newConversation');
          } catch (innerErr: any) {
            vscode.window.showErrorMessage(`Failed to start new session: ${innerErr?.message || innerErr}`);
          }
        }
        return;
      }

      vscode.window.showErrorMessage(`Failed to open session: ${errDetail}`);
    }
  });

  // Open a local A2A agent session — loads history WITHOUT switching the
  // active session / disconnecting the parent agent. The local A2A agent
  // runs in its own subprocess; clicking it in the tree should show its
  // conversation history in a read-only view (or switch focus).
  const openLocalAgentSessionCmd = vscode.commands.registerCommand('acp.openLocalAgentSession', async (arg?: any) => {
    const agentName: string | undefined = arg?.agentName;
    const sessionId: string | undefined = arg?.sessionId;
    if (!agentName || !sessionId) {
      return;
    }
    try {
      await vscode.commands.executeCommand('acp-chat.focus');

      // Load the session on the SPAWNED agent's connection.
      // We call loadSession directly — the spawned agent is already
      // connected (registered via registerExternalSession), so
      // ensureConnected will find its connection without spawning a
      // new process. We DO NOT disconnect the parent agent.
      await sessionManager.loadSession(agentName, sessionId);
    } catch (e: any) {
      logError('Failed to open local agent session', e);
      vscode.window.showErrorMessage(`Failed to load local agent session: ${e?.message || 'Unknown error'}`);
    }
  });

  // Pagination cursor: append the next page to the agent-sourced list.
  const loadMoreSessionsCmd = vscode.commands.registerCommand('acp.loadMoreSessions', async (agentName?: string) => {
    if (!agentName) {
      return;
    }
    await sessionTreeProvider.loadMore(agentName);
  });

  // Copy session ID to clipboard (right-click on a session tree item).
  const copySessionIdCmd = vscode.commands.registerCommand('acp.copySessionId', async (arg?: any) => {
    const sessionId = arg?.sessionId;
    if (!sessionId) {
      return;
    }
    await vscode.env.clipboard.writeText(sessionId);
    vscode.window.showInformationMessage(`Copied session ID: ${sessionId}`);
  });

  // Forget a single locally-cached session (right-click on a local session).
  const forgetSessionCmd = vscode.commands.registerCommand('acp.forgetSession', async (arg?: any) => {
    const agentName = arg?.agentName;
    const sessionId = arg?.sessionId;
    if (!agentName || !sessionId) {
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Forget session from local history? This removes it from the sidebar list.`,
      { modal: true },
      'Forget',
    );
    if (confirm !== 'Forget') {
      return;
    }
    sessionTreeProvider.removeSession(agentName, sessionId);
  });

  // Delete Session (ACP session/delete — removes from agent-side history)
  const deleteSessionCmd = vscode.commands.registerCommand('acp.deleteSession', async (arg?: any) => {
    const agentName = arg?.agentName;
    const sessionId = arg?.sessionId;
    if (!agentName || !sessionId) {
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      `Delete session "${sessionId}" from the agent's history? This cannot be undone.`,
      { modal: true },
      'Delete',
    );
    if (confirm !== 'Delete') {
      return;
    }

    try {
      await sessionManager.deleteSession(agentName, sessionId);
      vscode.window.setStatusBarMessage(`Session deleted from ${agentName}.`, 5000);
      sessionTreeProvider.removeSession(agentName, sessionId);
      // If the deleted session was the active one, clear the chat so
      // the user doesn't try to prompt a deleted session.
      const activeId = sessionManager.getActiveSessionId();
      if (activeId === sessionId) {
        // Clear stale workspaceState so the webview welcome button does not
        // offer "Resume <agent>" for the session we just deleted.
        context.workspaceState.update('acp.lastConnectedAgent', undefined);
        context.workspaceState.update('acp.lastConnectedAgentDisplay', undefined);
        context.workspaceState.update('acp.lastConnectedSessionId', undefined);
        await sessionManager.clearActiveSession();
        chatWebviewProvider.clearChat();
      }
    } catch (e: any) {
      // Agent-side delete failed (e.g. "no rollout found"). Fall back to local-only removal.
      log(`deleteSession: agent-side delete failed, falling back to local-only: ${e?.message || e}`);
      sessionTreeProvider.removeSession(agentName, sessionId);
      // Also clear chat if this was the active session.
      const activeId = sessionManager.getActiveSessionId();
      if (activeId === sessionId) {
        context.workspaceState.update('acp.lastConnectedAgent', undefined);
        context.workspaceState.update('acp.lastConnectedAgentDisplay', undefined);
        context.workspaceState.update('acp.lastConnectedSessionId', undefined);
        await sessionManager.clearActiveSession();
        chatWebviewProvider.clearChat();
      }
      vscode.window.showWarningMessage(
        `The agent could not delete session "${sessionId}" (it may no longer exist on the agent side). ` +
          `It has been removed from the local history list.`,
      );
    }
  });

  // Logout (ACP logout — terminates authenticated session)
  const logoutCmd = vscode.commands.registerCommand('acp.logout', async (item?: any) => {
    const agentName = item?.agentName || sessionManager.getActiveAgentName();
    if (!agentName) {
      vscode.window.showInformationMessage('No agent connected.');
      return;
    }
    try {
      await sessionManager.logout(agentName);
      vscode.window.showInformationMessage(`Logged out from ${agentName}.`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Logout failed: ${e?.message || e}`);
    }
  });

  // Fork Session (ACP session/fork — experimental, branches a conversation)
  const forkSessionCmd = vscode.commands.registerCommand('acp.forkSession', async (arg?: any) => {
    const agentName = arg?.agentName || sessionManager.getActiveAgentName();
    const sessionId = arg?.sessionId || sessionManager.getActiveSession()?.sessionId;
    if (!agentName || !sessionId) {
      vscode.window.showInformationMessage('No active session to fork.');
      return;
    }
    try {
      await sessionManager.forkSession(agentName, sessionId);
      // After forking, load the forked session's history into the chat view
      // so the user sees the branched conversation immediately.
      const forkedId = sessionManager.getActiveSessionId();
      if (forkedId && forkedId !== sessionId) {
        const caps = sessionManager.getCachedCapabilities(agentName);
        if (caps?.load) {
          await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Loading forked session…', cancellable: false },
            async () => {
              await sessionManager.loadSession(agentName, forkedId);
            },
          );
        }
      }
      vscode.window.showInformationMessage(`Forked session from ${agentName}.`);
    } catch (e: any) {
      vscode.window.showWarningMessage(`Fork not available: ${e?.message || e}`);
    }
  });

  // Fork to Another Agent — takes the current conversation and continues it
  // in a different agent. Unlike acp.forkSession (same-agent fork via ACP
  // session/fork), this creates a NEW session in a DIFFERENT agent and sends
  // the conversation history as the first prompt.
  const forkToAgentCmd = vscode.commands.registerCommand('acp.forkToAgent', async (arg?: any) => {
    const sourceAgentName = arg?.agentName || sessionManager.getActiveAgentName();
    const sessionId = arg?.sessionId || sessionManager.getActiveSession()?.sessionId;
    if (!sourceAgentName || !sessionId) {
      vscode.window.showInformationMessage('No active session to fork.');
      return;
    }

    // Get available agents (exclude the source agent)
    const configs = getAgentConfigs();
    const otherAgents = Object.entries(configs)
      .filter(([name]) => name !== sourceAgentName)
      .map(([name, cfg]) => ({
        label: cfg.displayName || name,
        description: name,
        detail: cfg.command + ' ' + (cfg.args || []).join(' '),
      }));

    if (otherAgents.length === 0) {
      vscode.window.showInformationMessage('No other agents configured. Add agents in settings (acp.agents).');
      return;
    }

    const picked = await vscode.window.showQuickPick(otherAgents, {
      placeHolder: `Continue conversation from ${sourceAgentName} in...`,
      title: 'Fork to Another Agent',
    });
    if (!picked) {
      return;
    }

    const targetAgentName = picked.description!;

    try {
      // 1. Export the conversation from the webview
      const exported = await chatWebviewProvider.requestConversationExport(10000, sessionId);
      let conversationText = exported.text;
      if (!conversationText.trim() && /kiro/i.test(sourceAgentName)) {
        // The session is owned by another process (a terminal `kiro-cli chat`), so
        // session/load is refused and the panel has nothing to export. Forking only
        // reads, so read the transcript off disk instead: kiro writes it beside the
        // session metadata as sessions/cli/<id>.jsonl (or sess_<id>/messages.jsonl
        // for IDE sessions). The metadata .json next to it holds no messages, which
        // is why this looked impossible at first.
        const diskItems = readKiroTranscript(sessionId);
        if (diskItems.length > 0) {
          conversationText = exportConversation(diskItems);
          log(`forkToAgent: recovered ${diskItems.length} message(s) from the kiro transcript on disk`);
        }
      }
      if (!conversationText.trim()) {
        // Distinguish "empty" from "not available here". A session picked in the
        // tree that this window never loaded — or one whose session/load was
        // refused because another process owns it — has no history to export, and
        // for some agents there is no local fallback: kiro keeps no transcript on
        // disk (its session files carry metadata only; the conversation lives in
        // the kiro process and its backend), so a locked session cannot be read
        // at all. Saying "the session is empty" sent people looking for the wrong
        // problem.
        const isActive = sessionManager.getActiveSession()?.sessionId === sessionId;
        vscode.window.showWarningMessage(
          isActive
            ? 'No conversation to fork — this session has no messages yet.'
            : 'No conversation to fork — this window has no history for that session. ' +
                'Open it here first (a session held by another process cannot be read), then fork.',
        );
        return;
      }

      // 1a. Refuse to fork while a compaction is in progress. Forking mid-
      // compaction both (i) kills the source agent while it is still
      // summarizing the older history (disconnectAgent → SIGTERM aborts the
      // compaction, losing those summaries) and (ii) exports only the
      // in-progress compaction summary, so the target receives a near-empty
      // prompt. Wait for the compaction to finish, then fork.
      if (exported.compactionInProgress) {
        vscode.window.showWarningMessage(
          `${sourceAgentName} is currently compacting its conversation. Wait for compaction to finish, then fork again.`,
        );
        log(`forkToAgent: blocked — compaction in progress on ${sourceAgentName}`);
        return;
      }

      // 1b. Summarize it. Sending the raw transcript re-embeds the entire
      // conversation as a single text block, which pushed the target agent past
      // its context window on the very first prompt (an observed fork carried
      // 822k chars, itself containing an earlier fork's transcript verbatim).
      // A summary is what the target actually needs to continue.
      //
      // EXCEPTION: if the export ALREADY starts at a compaction boundary, the
      // content IS the post-compaction summary (the agent's own compaction
      // already summarized the older history). Re-summarizing it collapses the
      // context further — a real fork turned 427K chars of already-summarized
      // context into a useless 27 chars. In that case send the export raw.
      let forkBody = conversationText;
      let forkedAsSummary = true;
      if (exported.exportStartsAtCompactionBoundary) {
        // The source agent's compaction already produced the summary; sending
        // it verbatim preserves the context instead of double-summarizing it.
        forkedAsSummary = true;
        log(
          `forkToAgent: export starts at compaction boundary — sending ${conversationText.length} chars verbatim (no re-summarize)`,
        );
      } else {
        const summaryMessages = exported.messages.length
          ? exported.messages
          : [{ role: 'user', content: conversationText }];
        try {
          const summarized = await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `Summarizing conversation from ${sourceAgentName}...`,
              cancellable: false,
            },
            // Session id is the TARGET: the fork summary is attributed to the
            // session the user is about to enter, so its proxy span groups with
            // that conversation rather than the source one it summarizes.
            async () =>
              summarizeSession(
                `Forked from ${sourceAgentName}`,
                summaryMessages,
                readSessionSummarySettings(),
                fetch,
                sessionId,
              ),
          );
          forkBody = summarized.summary;
          log(
            `forkToAgent: summarized ${conversationText.length} chars → ${forkBody.length} chars via ${summarized.model}`,
          );
        } catch (e: any) {
          // Never silently fall back to the raw transcript — that is the exact
          // behaviour that blew up the target's context. Make it the user's call.
          const choice = await vscode.window.showWarningMessage(
            `Could not summarize the conversation (${e?.message || e}).`,
            {
              modal: true,
              detail: `Send the full transcript instead? It is ${conversationText.length} characters and may exceed ${targetAgentName}'s context window.`,
            },
            'Send full transcript',
          );
          if (choice !== 'Send full transcript') {
            return;
          }
          forkedAsSummary = false;
          log(`forkToAgent: summarize failed (${e?.message || e}); user chose the full transcript`);
        }
      }

      // 2. Connect to the target agent and create a new session
      // Suppress intermediate active-session-changed(null) during the
      // disconnect+reconnect — otherwise the webview briefly flashes
      // "🔄 Resume <sourceAgent>" (the source agent is still the last
      // connected agent) before the target session is ready.
      chatWebviewProvider.suppressWebviewUpdates = true;
      try {
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Starting session with ${targetAgentName}...`,
            cancellable: false,
          },
          async () => {
            await sessionManager.connectToAgent(targetAgentName);
          },
        );
      } finally {
        chatWebviewProvider.suppressWebviewUpdates = false;
        chatWebviewProvider.notifyActiveSessionChanged();
      }

      // The fork reuses the same webview panel that was showing the SOURCE
      // agent's conversation. connectToAgent only fires active-session-changed
      // (→ notifyActiveSessionChanged → sendCurrentState), which does NOT clear
      // the panel — so without an explicit reset the new agent's view would
      // still show the prior agent's raw chat above the fork summary. Clear it
      // so the target panel shows only the summary (and the target's reply).
      chatWebviewProvider.clearChat(false);

      // 3. Send the conversation as a continuation prompt
      // Carry the SOURCE agent's injected memory/skills (persona, scenes,
      // available_skills) into the fork so the target agent sees the context
      // the source was working with. The target still gets its OWN memory/
      // skills injected fresh on this prompt (sendPrompt recalls the target
      // agent's profile), and uses its own on subsequent turns.
      //
      // recallMemoryForAgent falls back to a fresh recall of the source
      // agent's profile when the per-session cache is empty (e.g. after a
      // VS Code reload, where the cache is not persisted).
      // Pass the SOURCE sessionId so recallMemoryForAgent looks up the
      // source session's injected-memory cache. The active session has
      // already switched to the target agent by this point.
      const sourceMemory = await sessionManager.recallMemoryForAgent(sourceAgentName, forkBody, sessionId);
      const forkPrompt = [
        forkedAsSummary
          ? 'The following is a summary of a conversation from another agent. Please continue this conversation:'
          : 'The following is a conversation from another agent. Please continue this conversation:',
        '',
        '---',
        '',
        ...(sourceMemory ? ['Context (memory & skills) from the source agent:', '', sourceMemory, '', '---', ''] : []),
        forkBody,
        '',
        '---',
        '',
        'Please continue from where the conversation left off.',
      ].join('\n');

      // 3. Send the conversation as a continuation prompt.
      // Dispatch through the webview (not sessionManager.sendPrompt directly)
      // so the webview sets up its streaming lifecycle (promptStart →
      // isProcessing → streaming chunks → promptEnd). Calling sendPrompt
      // directly from the extension host bypasses the webview's prompt
      // setup, causing the agent's streaming response to not render.
      // hideBubble=true: the forked summary is sent to the agent for context
      // but not rendered as a user bubble in the panel (the user only wants
      // to see the target agent's reply, not the summary of the source chat).
      chatWebviewProvider.dispatchPrompt(forkPrompt, true);

      vscode.window.showInformationMessage(`Forked conversation from ${sourceAgentName} to ${targetAgentName}.`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to fork to ${targetAgentName}: ${e?.message || e}`);
    }
  });

  // Add Agent Configuration
  const addAgentCmd = vscode.commands.registerCommand('acp.addAgent', async () => {
    const name = await vscode.window.showInputBox({
      prompt: 'Agent name',
      placeHolder: 'my-agent',
      title: 'Add ACP Agent',
    });
    if (!name) {
      return;
    }

    const command = await vscode.window.showInputBox({
      prompt: 'Command to launch the agent',
      placeHolder: 'npx',
      title: 'Agent Command',
    });
    if (!command) {
      return;
    }

    const argsStr = await vscode.window.showInputBox({
      prompt: 'Arguments (space-separated)',
      placeHolder: '-y @my-org/agent',
      title: 'Agent Arguments',
    });
    const args = argsStr ? argsStr.split(/\s+/) : [];

    const config = vscode.workspace.getConfiguration('acp');
    // Write only into the user (Global) layer — do not copy package.json
    // defaults into settings.json (object settings are merged with defaults).
    const inspected = config.inspect<Record<string, any>>('agents');
    const agents: Record<string, any> = { ...(inspected?.globalValue || {}) };
    agents[name] = { command, args };
    await config.update('agents', agents, vscode.ConfigurationTarget.Global);
    sessionTreeProvider.refresh();
    vscode.window.showInformationMessage(`Agent "${name}" added.`);
    sendEvent('agent/added');
  });

  // Remove Agent
  // Sessions are irrelevant — this only edits `acp.agents` settings. Works
  // whether the agent is connected, disconnected, or has never had a session.
  const removeAgentCmd = vscode.commands.registerCommand('acp.removeAgent', async (item?: any) => {
    const config = vscode.workspace.getConfiguration('acp');
    const agentNames = getAgentNames();
    if (agentNames.length === 0) {
      vscode.window.showInformationMessage('No agents configured.');
      return;
    }

    // Tree context menu passes AgentTreeItem (`agentName` / `id`). Command
    // Palette passes nothing → QuickPick. Do not require a live session.
    const name =
      (typeof item?.agentName === 'string' && item.agentName) ||
      (typeof item?.id === 'string' && agentNames.includes(item.id) ? item.id : undefined) ||
      (await vscode.window.showQuickPick(agentNames, {
        placeHolder: 'Select agent to remove',
        title: 'Remove ACP Agent',
      }));
    if (!name) {
      return;
    }

    const confirm = await vscode.window.showWarningMessage(`Remove agent "${name}"?`, { modal: true }, 'Remove');
    if (confirm !== 'Remove') {
      return;
    }

    // Disconnect if connected
    if (sessionManager.isAgentConnected(name)) {
      await sessionManager.disconnectAgent(name);
    }

    // Object settings merge with package.json defaults. Deleting a key from
    // the merged view and writing the rest still leaves built-in agents
    // (e.g. "Kiro CLI") in the default layer, so they reappear in the list.
    // Tombstone with null — same as terminal.integrated.profiles.* removal.
    const inspected = config.inspect<Record<string, any>>('agents');
    const globalAgents: Record<string, any> = { ...(inspected?.globalValue || {}) };
    globalAgents[name] = null;
    await config.update('agents', globalAgents, vscode.ConfigurationTarget.Global);

    // Also tombstone in workspace settings if that layer defines the agent.
    if (inspected?.workspaceValue && Object.prototype.hasOwnProperty.call(inspected.workspaceValue, name)) {
      const workspaceAgents: Record<string, any> = { ...inspected.workspaceValue };
      workspaceAgents[name] = null;
      await config.update('agents', workspaceAgents, vscode.ConfigurationTarget.Workspace);
    }

    sessionTreeProvider.refreshAll();
    vscode.window.showInformationMessage(`Agent "${name}" removed.`);
    sendEvent('agent/removed', { agentName: name });
  });

  // Attach File
  const attachFileCmd = vscode.commands.registerCommand('acp.attachFile', async () => {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: 'Attach',
      title: 'Attach File to Chat',
    });
    if (uris && uris.length > 0) {
      chatWebviewProvider.attachFile(uris[0]);
    }
  });

  // Browse Registry
  const browseRegistryCmd = vscode.commands.registerCommand('acp.browseRegistry', async () => {
    sendEvent('registry/browse');
    try {
      const agents = await fetchRegistry();
      const items = agents.map((a) => ({
        label: a.name,
        description: a.command,
        detail: a.description || '',
      }));
      if (items.length === 0) {
        vscode.window.showInformationMessage('No agents found in registry.');
        return;
      }
      await vscode.window.showQuickPick(items, {
        placeHolder: 'ACP Agent Registry',
        title: 'Available ACP Agents',
      });
    } catch (e: any) {
      vscode.window.showErrorMessage(`Failed to fetch registry: ${e.message}`);
    }
  });

  // --- Register disposables ---
  context.subscriptions.push(
    treeView,
    chatViewRegistration,
    statusBarManager,
    connectAgentCmd,
    newConversationCmd,
    disconnectAgentCmd,
    openChatCmd,
    sendPromptCmd,
    cancelTurnCmd,
    toggleFollowAgentCmd,
    restartAgentCmd,
    showLogCmd,
    showTrafficCmd,
    exportTrafficCmd,
    reviewVoiceMemoryCmd,
    voiceDiagnosticsCmd,
    retryVoiceTakeCmd,
    setModeCmd,
    setModelCmd,
    refreshAgentsCmd,
    refreshSessionsCmd,
    openSessionCmd,
    openLocalAgentSessionCmd,
    loadMoreSessionsCmd,
    copySessionIdCmd,
    forgetSessionCmd,
    deleteSessionCmd,
    logoutCmd,
    forkSessionCmd,
    forkToAgentCmd,
    nesRegistration,
    nesAcceptCmd,
    nesRejectCmd,
    addAgentCmd,
    removeAgentCmd,
    attachFileCmd,
    browseRegistryCmd,
    {
      dispose: () => {
        sessionManager.dispose();
        sessionUpdateHandler.dispose();
        chatWebviewProvider.dispose();
        sessionTreeProvider.dispose();
        nesManager.dispose();
        disposeChannels();
      },
    },
  );

  sendEvent('extension/activated', {
    version: vscode.extensions.getExtension('formulahendry.acp-client')?.packageJSON?.version ?? 'unknown',
  });
  log('ACP Client extension activated.');

  // --- Workspace / config change refresh ---
  // When a new workspace folder is opened (new repo), the tree view's
  // cached children become stale — the session list for the new cwd is
  // different. Force a full tree refresh so agent details appear
  // immediately without requiring the user to close/reopen the sidebar.
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      log('Workspace folders changed — refreshing session tree.');
      kiroDiscovery?.refresh();
      sessionTreeProvider.refreshAll();
    }),
  );

  // When ACP agent configuration changes in settings.json, refresh the
  // tree so newly-added agents appear without a manual reload.
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('acp.agents') || e.affectsConfiguration('acp')) {
        log('ACP configuration changed — refreshing session tree.');
        sessionTreeProvider.refreshAll();
      }
    }),
  );
}

export function deactivate(): Thenable<void> | undefined {
  log('ACP Client extension deactivating...');
  // Ensure agent processes are killed even when context.subscriptions
  // dispose doesn't run (e.g. VSCode force-quit).  The synchronous
  // dispose also avoids the 5-second SIGKILL timeout race.
  if (_sessionManager) {
    _sessionManager.dispose();
    _sessionManager = undefined;
  }
  // End the open session spans and flush them (bounded: an unreachable
  // collector must not hold up shutdown). Resolves at once when tracing is off.
  return otelShutdown();
}
