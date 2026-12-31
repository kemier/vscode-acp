import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A mid-turn queue must survive Reload Window and come back when the same
 * session is resumed. The live webview array dies with the reload, so the
 * entries have to be written to vscode.setState and rebound only to the
 * session that owned them.
 */

const SOURCE = path.resolve(__dirname, '../../src/ui/ChatWebviewProvider.ts');

function asRenderedWebview(srcText: string): string {
  return srcText.replace(/\\\\/g, '\\');
}

function extractFunction(name: string, deps: string[] = []): (...args: any[]) => any {
  const src = fs.readFileSync(SOURCE, 'utf8');
  const slice = (fnName: string): string => {
    const startIdx = src.indexOf('function ' + fnName + '(');
    assert.ok(startIdx >= 0, fnName + ' not found in ChatWebviewProvider.ts');
    const bodyStart = src.indexOf('{', startIdx);
    let depth = 1;
    let i = bodyStart + 1;
    for (; i < src.length && depth > 0; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') depth--;
    }
    return src.slice(startIdx, i);
  };
  const preamble = deps.map((d) => asRenderedWebview(slice(d))).join('\n');
  return new Function(
    preamble + '\nreturn (' + asRenderedWebview(slice(name)) + ')',
  )() as (...args: any[]) => any;
}

function extractFn(name: string): string {
  const src = fs.readFileSync(SOURCE, 'utf8');
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' not found');
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) break;
    }
  }
  return src.slice(start, i + 1);
}

suite('queue reload persistence', () => {
  const reconcileRestoredQueue = extractFunction('reconcileRestoredQueue', [
    'snapshotMessageQueueEntries',
    'countHistoryUserTexts',
  ]);

  test('saveState and restoreState carry the per-session queue', () => {
    const src = fs.readFileSync(SOURCE, 'utf8');
    assert.ok(src.includes('messageQueueBySession: messageQueueBySession'), 'saveState must persist the queue map');
    const restore = extractFn('restoreState');
    assert.ok(restore.includes('saved.messageQueueBySession'), 'restoreState must read the saved queue');
    assert.ok(restore.includes('restoredFromDisk = true'), 'restored entries must be marked for the resume settle');
  });

  test('same-session resume rebinds the queue instead of wiping it', () => {
    const start = extractFn('handleLoadSessionStart');
    const connected = extractFn('showSessionConnected');
    assert.ok(start.includes('bindMessageQueueToSession('), 'load start must rebind the session queue');
    assert.ok(!start.includes('messageQueue = [];'), 'load start must not wipe a resumable queue');
    assert.ok(connected.includes('bindMessageQueueToSession(session.sessionId)'), 'connect must bind the session queue');
  });

  test('load end settles the restored queue and then drains it', () => {
    const end = extractFn('handleLoadSessionEnd');
    const settle = end.lastIndexOf('settleRestoredQueueAfterLoad();');
    const drainHold = end.lastIndexOf('drainReplayHold();');
    const drainQueue = end.lastIndexOf('drainRestoredQueueAfterLoad();');
    assert.ok(settle > 0 && drainHold > settle && drainQueue > drainHold, 'settle, then held sends, then queue drain');
  });

  test('a plain queued message stays even when the transcript already has the same text', () => {
    const kept = reconcileRestoredQueue(
      [{ text: 'continue', steered: false, bubbleShown: false }],
      [{ kind: 'message', role: 'user', text: 'continue' }],
      [{ kind: 'message', role: 'user', text: 'continue' }],
    );
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].text, 'continue');
  });

  test('a steered message the replay newly recorded is not sent again', () => {
    const kept = reconcileRestoredQueue(
      [{ text: 'also check the tests', steered: true, bubbleShown: false }],
      [{ kind: 'message', role: 'user', text: 'fix the spinner' }],
      [
        { kind: 'message', role: 'user', text: 'fix the spinner' },
        { kind: 'message', role: 'user', text: 'also check the tests' },
      ],
    );
    assert.strictEqual(kept.length, 0);
  });

  test('a steered message the agent never stored is queued again without steer flags', () => {
    const kept = reconcileRestoredQueue(
      [{ text: 'also check the tests', steered: true, steerPending: true, bubbleShown: false, queueId: 'q-1' }],
      [{ kind: 'message', role: 'user', text: 'fix the spinner' }],
      [{ kind: 'message', role: 'user', text: 'fix the spinner' }],
    );
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].steered, false);
    assert.strictEqual(kept[0].steerPending, false);
    assert.strictEqual(kept[0].queueId, 'q-1');
  });
});
