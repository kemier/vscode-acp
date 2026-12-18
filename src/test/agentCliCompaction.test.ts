import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Agent CLI compaction must reset memory-inject gates without wiping the
 * webview transcript. session/load on agent-cli-acp replays nothing, so the
 * saved chatHistory is the only copy of the conversation.
 */
const WEBVIEW = path.resolve(__dirname, '../../src/ui/ChatWebviewProvider.ts');

suite('Agent CLI compaction preserves the transcript', () => {
  const src = fs.readFileSync(WEBVIEW, 'utf8');

  test('flushCompactionMessages returns before the history wipe for Agent CLI', () => {
    const flush = src.indexOf('function flushCompactionMessages()');
    assert.ok(flush > 0, 'flushCompactionMessages missing');
    const body = src.slice(flush, flush + 8000);
    const preserve = body.indexOf('if (isAgentCliAgent())');
    const wipe = body.indexOf('chatHistory = _preserved');
    assert.ok(preserve > 0, 'Agent CLI preserve branch missing');
    assert.ok(wipe > preserve, 'Agent CLI branch must run before the history wipe');
    assert.ok(body.indexOf("type: 'compactionCompleted'") > preserve, 'memory gates still reset');
  });

  test('manual /compact promptEnd completes for Agent CLI', () => {
    assert.ok(
      src.includes('isClaudeAgent() || isPiAgent() || isAgentCliAgent()'),
      'Agent CLI /compact would wait for a notice that never arrives',
    );
  });

  test('/clear resets memory gates for the same session', () => {
    assert.ok(src.includes("type: 'contextCleared'"), 'webview does not signal /clear');
    assert.ok(src.includes("case 'contextCleared'"), 'host does not reset memory gates on /clear');
  });
});
