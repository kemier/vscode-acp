#!/usr/bin/env node
/*
 * Sync Claude Code CLI settings from the Mac to a remote host (Ubuntu by default).
 *
 * The Mac proxy (responses-vllm-proxy, :8317) is the SINGLE front door for BOTH
 * hosts: it routes PER MODEL, so one ANTHROPIC_BASE_URL fronts Ubuntu's llama-server
 * and Mac's Ollama at once (config.yaml: provider "default" -> 192.168.124.14:8080
 * for unqualified slugs; provider "mac", prefix "mac" -> 127.0.0.1:11434).
 * Verified from Ubuntu: "qwen3.8-flash-next-coder-iq1_m" -> strata, "mac/qwen38-4b-nothink"
 * -> Mac Ollama. So the routing block is NOT host-local — it follows the Mac:
 *   ANTHROPIC_BASE_URL   = the proxy (both hosts)
 *   ANTHROPIC_MODEL      = the strata slug, unqualified -> Ubuntu strata serves the
 *                          main agent in the terminal CLI AND in the ACP path
 *   CLAUDE_CODE_SUBAGENT_MODEL = a mac/ alias -> subagents run on Mac Ollama
 *   CLAUDE_ACP_AVAILABLE_MODELS / MAX_CONTEXT_TOKENS -> the proxy's catalog
 *
 * Only these stay host-local:
 *   ANTHROPIC_AUTH_TOKEN -> the remote's own key (the Mac's token IS Ubuntu's strata
 *                           key, so it is carried over, not invented)
 *   hooks                -> Mac's `rtk hook claude` binary is Mac-only; the remote
 *                           keeps its own hooks (Ubuntu: cbm-* codebase-memory)
 *   permissions          -> grants are per-host; take Mac's policy (defaultMode/deny)
 *                           but never graft Mac's allow entries onto another host
 *
 *   npm run sync:settings                 # dry-run: print the diff, write nothing
 *   npm run sync:settings --apply         # write the merged file over ssh
 *   npm run sync:settings --direct        # opt out of the proxy: remote llama-server
 *                                           (mac/ subagent aliases then 404-route —
 *                                           Ubuntu's :8080 ignores the model slug and
 *                                           silently serves its own model)
 *   ACP_SYNC_HOST="win-pc" npm run sync:settings --apply
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const child_process = require("child_process");

const HOST = process.env.ACP_SYNC_HOST || "workstation";
const APPLY = process.argv.includes("--apply");
const DIRECT = process.env.ACP_DIRECT_URL || (process.argv.includes("--direct") ? "http://127.0.0.1:8080" : null);
const MAC_PROXY_URL = process.env.ACP_MAC_PROXY_URL || "http://192.168.124.5:8317";

// Remote llama-server, used only with --direct.
const REMOTE_DIRECT_URL = process.env.ACP_REMOTE_BASE_URL || "http://127.0.0.1:8080";
// The Mac's settings.env token authenticates against Ubuntu's llama-server
// (verified 200), so it doubles as the proxy's key. Read it rather than
// hardcoding, so no secret is added to a tracked file.
const REMOTE_TOKEN = process.env.ACP_REMOTE_TOKEN || (() => {
  const mac = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude/settings.json"), "utf8"));
  return (mac.env || {}).ANTHROPIC_AUTH_TOKEN;
})();

const HOST_LOCAL_ENV = ["ANTHROPIC_AUTH_TOKEN"];

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function remoteSettingsPath() {
  return process.env.ACP_REMOTE_SETTINGS || "/home/kemier/.claude/settings.json";
}

function ssh(cmd, stdin) {
  const args = ["-o", "ConnectTimeout=10", HOST, cmd];
  const r = stdin === undefined
    ? child_process.spawnSync("ssh", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
    : child_process.spawnSync("ssh", args, { input: stdin, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const code = r.status ?? r.exitCode ?? r.code;
  if (code !== 0) throw new Error(`ssh failed (${code}): ${cmd}\n${r.stderr || ""}`);
  return (r.stdout || "").trim();
}

function merge(mac, remote) {
  const out = JSON.parse(JSON.stringify(mac));

  // --- env: Mac's routing block, plus the remote's own key ---
  const env = Object.assign({}, mac.env || {});
  const remoteEnv = remote.env || {};
  for (const k of HOST_LOCAL_ENV) if (remoteEnv[k] !== undefined) env[k] = remoteEnv[k];
  env["ANTHROPIC_AUTH_TOKEN"] = REMOTE_TOKEN;
  // Mac's env names the proxy as 127.0.0.1 (its own local alias). From another
  // host that address is not the proxy, so rewrite to the LAN URL.
  env["ANTHROPIC_BASE_URL"] = DIRECT ? (DIRECT === true ? REMOTE_DIRECT_URL : DIRECT) : MAC_PROXY_URL;
  out.env = env;

  // --- acpEndpoints: Mac's list; the remote's own llama-server for strata-ubuntu ---
  const eps = [];
  for (const ep of mac.acpEndpoints || []) {
    const e = JSON.parse(JSON.stringify(ep));
    if (e.id === "strata-ubuntu" && DIRECT) e.baseUrl = DIRECT === true ? REMOTE_DIRECT_URL : DIRECT;
    eps.push(e);
  }
  for (const ep of remote.acpEndpoints || []) {
    if (!eps.some((e) => e.id === ep.id)) eps.push(ep);
  }
  out.acpEndpoints = eps;

  // --- permissions: Mac's policy, the remote's grants ---
  const perm = Object.assign({}, remote.permissions || {});
  if ((mac.permissions || {}).defaultMode !== undefined) perm.defaultMode = mac.permissions.defaultMode;
  if ((mac.permissions || {}).deny !== undefined) perm.deny = mac.permissions.deny;
  out.permissions = perm;

  // --- hooks: the remote's own (Mac's reference a Mac-only rtk binary) ---
  if (remote.hooks) out.hooks = remote.hooks;
  else delete out.hooks;

  return out;
}

function flatten(obj, prefix, into) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, into);
    else into[key] = JSON.stringify(v);
  }
  return into;
}

function diffLines(before, after) {
  const a = flatten(before, "", {});
  const b = flatten(after, "", {});
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const lines = [];
  for (const k of keys) {
    if (a[k] === b[k]) continue;
    lines.push(`- ${k} = ${a[k] ?? "(absent)"}`);
    lines.push(`+ ${k} = ${b[k] ?? "(absent)"}`);
  }
  return lines;
}

function main() {
  const macPath = path.join(os.homedir(), ".claude/settings.json");
  const mac = readJson(macPath);
  const remotePath = remoteSettingsPath();
  const remote = JSON.parse(ssh(`cat ${remotePath}`, undefined));

  const merged = merge(mac, remote);
  const lines = diffLines(remote, merged);

  console.log(`mac ${macPath} -> ${HOST} ${remotePath}`);
  console.log(`base_url: ${merged.env.ANTHROPIC_BASE_URL} | main: ${merged.env.ANTHROPIC_MODEL} | subagent: ${merged.env.CLAUDE_CODE_SUBAGENT_MODEL}`);
  console.log(`keys changed: ${lines.length / 2}`);
  lines.forEach((l) => console.log(l));

  if (!APPLY) {
    console.log("\ndry-run only — pass --apply to write");
    return 0;
  }

  const json = JSON.stringify(merged, null, 2) + "\n";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 17);
  const cmd = `cp ${remotePath} ${remotePath}.pre-sync-${stamp} && cat > ${remotePath}`;
  ssh(cmd, json);
  const verify = ssh(`cat ${remotePath}`, undefined);
  const parsed = JSON.parse(verify);
  const ok = JSON.stringify(parsed) === JSON.stringify(merged);
  console.log(`wrote ${remotePath} (backup ${remotePath}.pre-sync-${stamp}); round-trip ${ok ? "OK" : "MISMATCH"}`);
  return ok ? 0 : 1;
}

process.exit(main());
