import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import { PermissionHandler } from '../handlers/PermissionHandler';

/**
 * Cursor has no Full access session mode. The composer offers it as a separate
 * permission switch: always-approve on the agent, and allowAll for that session's
 * client prompts. Agent / Plan / Ask stay on the mode picker.
 */

const ROOT = path.resolve(__dirname, '../..');
const sm = fs.readFileSync(path.join(ROOT, 'src/core/SessionManager.ts'), 'utf8');
const permission = fs.readFileSync(path.join(ROOT, 'src/handlers/PermissionHandler.ts'), 'utf8');
const history = fs.readFileSync(path.join(ROOT, 'src/core/SessionHistoryStore.ts'), 'utf8');
const provider = fs.readFileSync(path.join(ROOT, 'src/ui/ChatWebviewProvider.ts'), 'utf8');

function bodyOf(source: string, signature: string): string {
  const at = source.indexOf(signature);
  assert.ok(at > 0, `not found: ${signature}`);
  const open = source.indexOf('{', source.indexOf(')', at));
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') {
      depth++;
    } else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(at, i + 1);
      }
    }
  }
  throw new Error(`unbalanced braces after ${signature}`);
}

suite('Cursor Full access picker', () => {
  const attachBody = bodyOf(sm, 'private attachFullAccessOption(');
  const setBody = bodyOf(sm, 'async setConfigOption(');
  const applyBody = bodyOf(sm, 'private async setSessionFullAccess(');
  const includeBody = bodyOf(sm, 'private configOptionsIncludeMode(');

  test('the picker is a permission option, not a session mode', () => {
    assert.ok(attachBody.includes("id: FULL_ACCESS_CONFIG_ID"), 'no full access option id');
    assert.ok(attachBody.includes("category: 'permission'"), 'full access must not use the mode category');
    assert.ok(attachBody.includes("name: 'Full access'"), 'Full access label missing');
    assert.ok(attachBody.includes("name: 'Permissions'"), 'Permissions label missing');
    assert.ok(!attachBody.includes("name: 'Ask'"), 'permission chip must not reuse the Ask mode name');
    assert.ok(attachBody.includes('synthesized: true'), 'option is not marked synthesized');
    assert.ok(!attachBody.includes("session/set_mode"), 'picker must not change the session mode');
  });

  test('mode detection does not treat the permission option as a mode picker', () => {
    assert.ok(!includeBody.includes('full_access'), 'permission option would hide the mode picker');
    assert.ok(!includeBody.includes("'permission'"), 'permission category would hide the mode picker');
  });

  test('applyConfigOptions re-attaches Full access after every agent replacement', () => {
    const body = bodyOf(sm, 'applyConfigOptions(sessionId: string');
    assert.ok(body.includes('this.attachFullAccessOption(session)'), 'Full access option is not re-attached');
  });

  test('choosing Full access is handled before the agent config RPC', () => {
    const intercept = setBody.indexOf('configId === FULL_ACCESS_CONFIG_ID');
    const rpc = setBody.indexOf('setSessionConfigOption');
    assert.ok(intercept > 0, 'full access is not intercepted');
    assert.ok(rpc > intercept, 'full access would be sent to the agent as a config id');
    assert.ok(setBody.includes('return this.setSessionFullAccess(session, value)'), 'choice is not applied locally');
  });

  test('turning it on resumes the live session with yoloMode and does not set a mode', () => {
    assert.ok(applyBody.includes('resumeSession'), 'live toggle does not use session/resume');
    assert.ok(applyBody.includes('yoloMode: enabled'), 'resume does not send yoloMode');
    assert.ok(!applyBody.includes('session/set_mode'), 'toggle must not send a mode id');
    assert.ok(!applyBody.includes('/always-approve'), 'toggle must not send the persisting slash command');
    assert.ok(!applyBody.includes('sendSlashCommand'), 'toggle must not go through a prompt');
    assert.ok(applyBody.includes('session.fullAccess = enabled'), 'session flag not stored');
  });

  test('a saved choice is restored on load and resume', () => {
    const loadBody = bodyOf(sm, 'private async loadSessionImpl(');
    const resumeBody = bodyOf(sm, 'private async resumeSessionImpl(');
    assert.ok(loadBody.includes('this.yoloMetaFor(agentName, sessionId)'), 'load does not restore yoloMode');
    assert.ok(resumeBody.includes('this.yoloMetaFor(agentName, sessionId)'), 'resume does not restore yoloMode');
    assert.ok(history.includes('fullAccess?: boolean'), 'history does not persist the choice');
  });

  test('the client auto-approves only the Full access session', () => {
    assert.ok(permission.includes('PermissionHandler.isSessionFullAccess'), 'permission handler ignores the session flag');
    assert.ok(sm.includes('PermissionHandler.isSessionFullAccess'), 'session manager does not publish the flag');
  });

  test('the webview keeps the synthesized permission chip', () => {
    const at = provider.indexOf("case 'config_option_update':");
    assert.ok(at > 0, 'config_option_update handler missing');
    const handler = provider.slice(at, at + 900);
    assert.ok(handler.includes('o.synthesized'), 'synthesized options are not preserved');
    assert.ok(provider.includes("case 'permission':"), 'permission picker has no icon');
  });
});

suite('session Full access auto-approve', () => {
  const previous = PermissionHandler.isSessionFullAccess;

  teardown(() => {
    PermissionHandler.isSessionFullAccess = previous;
  });

  function request(sessionId: string): any {
    return {
      sessionId,
      toolCall: { toolCallId: 'call-1', title: 'Execute `touch /tmp/full-access`' },
      options: [
        { optionId: 'allow_once', name: 'Yes', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'No', kind: 'reject_once' },
      ],
    };
  }

  test('Full access approves that session and still asks for another', async () => {
    const handler = new PermissionHandler() as any;
    const prompted: string[] = [];
    handler.handleManualPermission = async (params: any) => {
      prompted.push(params.sessionId);
      return { outcome: { outcome: 'cancelled' } };
    };
    PermissionHandler.isSessionFullAccess = (sessionId) => sessionId === 'full';

    const allowed = await handler.requestPermission(request('full'));
    assert.strictEqual(allowed.outcome.outcome, 'selected');
    assert.strictEqual(allowed.outcome.optionId, 'allow_once');
    assert.deepStrictEqual(prompted, []);

    const asked = await handler.requestPermission(request('other'));
    assert.strictEqual(asked.outcome.outcome, 'cancelled');
    assert.deepStrictEqual(prompted, ['other']);
  });
});
