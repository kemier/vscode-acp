import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The mid-turn composer had no way to say "Enter submits this".
 *
 * Reported as: dictate one message, and while it streams dictate a second — the
 * text appears in the composer, but the submit button still reads "Stop".
 *
 * Nothing was broken in the send pipeline. Two things compounded:
 *
 *   1. acp.voice.autoSend defaults to false, so a take is INSERTED into the
 *      composer and stops there, waiting for the user to submit it.
 *   2. Send and Stop are ONE toggle (#sendStopBtn). updateSendButton() opened
 *      with `if (isProcessing) return;`, so during a turn the toggle stayed
 *      pinned to its Stop face regardless of composer content — and clicking the
 *      only button CANCELLED the turn.
 *
 * So a dictated message sat in a composer whose single button aborted the turn,
 * with nothing on screen naming the path that actually queues it (Enter ->
 * handleSend -> isProcessing guard -> handleQueue). The fix is a hint, not a new
 * control: the toggle keeps its Stop face, because that is still the only way to
 * cancel.
 */

const SOURCE = path.resolve(__dirname, '../../src/ui/ChatWebviewProvider.ts');

/** Read a top-level `function name(...) {...}` block by brace matching. */
function extractFunction(name: string): string {
  const src = fs.readFileSync(SOURCE, 'utf8');
  const startIdx = src.indexOf('function ' + name + '(');
  assert.ok(startIdx >= 0, name + ' not found in ChatWebviewProvider.ts');
  let depth = 0;
  let i = src.indexOf('{', startIdx);
  const bodyStart = i;
  for (; i < src.length; i++) {
    if (src[i] === '{') {
      depth++;
    } else if (src[i] === '}') {
      depth--;
      if (depth === 0) {
        return src.slice(startIdx, i + 1);
      }
    }
  }
  assert.fail('unbalanced braces in ' + name);
  return src.slice(bodyStart);
}

interface HintState {
  hint: string;
  title: string;
}

/** The pure half of the fix — no DOM, so it can be asserted directly. */
function hintFor(isProcessing: boolean, hasContent: boolean): HintState {
  const composerToggleHint = new Function('return (' + extractFunction('composerToggleHint') + ')')() as (
    processing: boolean,
    content: boolean,
  ) => HintState;
  return composerToggleHint(isProcessing, hasContent);
}

interface ToggleView {
  title: string;
  disabled: boolean;
  btnText: string;
  hint: string;
  hintDisplay: string;
}

/**
 * Run the REAL updateSendButton against stubbed globals.
 *
 * The webview script cannot be imported, so the free variables it closes over
 * (promptInput, isProcessing, sendStopBtn, ...) are declared as `var`s in the
 * wrapper's own scope, which the extracted function then resolves. This is the
 * wiring half: composerToggleHint can be correct and still never reach the DOM.
 */
function runToggle(opts: {
  processing: boolean;
  text?: string;
  images?: number;
  video?: boolean;
  hasSession?: boolean;
  noHintElement?: boolean;
}): ToggleView {
  const sendStopBtn = { title: '', disabled: false, textContent: '■ Stop' };
  const queueHintEl = { textContent: 'stale', style: { display: 'block' } };
  const deps = {
    promptInput: { value: opts.text ?? '' },
    pendingImages: new Array(opts.images ?? 0),
    pendingVideoAttached: opts.video === true,
    hasActiveSession: opts.hasSession !== false,
    isProcessing: opts.processing,
    sendStopBtn,
    queueHintEl: opts.noHintElement ? null : queueHintEl,
  };
  const body = [
    'var promptInput = deps.promptInput;',
    'var pendingImages = deps.pendingImages;',
    'var pendingVideoAttached = deps.pendingVideoAttached;',
    'var hasActiveSession = deps.hasActiveSession;',
    'var isProcessing = deps.isProcessing;',
    'var sendStopBtn = deps.sendStopBtn;',
    'var queueHintEl = deps.queueHintEl;',
    'var wvProbe = function () {};',
    extractFunction('composerToggleHint'),
    extractFunction('updateSendButton'),
    'updateSendButton();',
    'return { title: sendStopBtn.title, disabled: sendStopBtn.disabled,',
    '         btnText: sendStopBtn.textContent, hint: queueHintEl === null ? "" : queueHintEl.textContent,',
    '         hintDisplay: queueHintEl === null ? "" : queueHintEl.style.display };',
  ].join('\n');
  return new Function('deps', body)(deps) as ToggleView;
}

suite('composerQueueHint', () => {
  test('idle: no badge, no tooltip override', () => {
    // The Send button's own disabled state is the idle affordance; inventing a
    // tooltip here would fight the native one.
    assert.deepStrictEqual(hintFor(false, true), { hint: '', title: '' });
    assert.deepStrictEqual(hintFor(false, false), { hint: '', title: '' });
  });

  test('mid-turn, empty composer: Stop is explained, no badge', () => {
    // Nothing to submit yet, so the only useful words are what the click does.
    const state = hintFor(true, false);
    assert.strictEqual(state.hint, '');
    assert.match(state.title, /cancel the current turn/);
  });

  test('mid-turn WITH content: the badge names the Enter path', () => {
    const state = hintFor(true, true);
    assert.notStrictEqual(state.hint, '', 'a badge must be visible, not hover-only');
    assert.match(state.hint, /Enter/i);
    assert.match(state.hint, /queue/i);
    // Both halves matter: what to press, and what the button would do instead.
    assert.match(state.title, /Enter to queue/i);
    assert.match(state.title, /Stop cancels the turn/i);
  });

  test('updateSendButton applies the tooltip DURING a turn', () => {
    // The regression this whole change exists for: the old first line was
    // `if (isProcessing) return;`, so the title was never touched mid-turn.
    const view = runToggle({ processing: true, text: 'second dictated message' });
    assert.match(view.title, /Enter to queue/i, 'tooltip must be set while processing');
    assert.strictEqual(view.hintDisplay, '', 'badge must be shown');
    assert.match(view.hint, /Enter/i);
    // The toggle must NOT become a Send button — cancelling still has to work.
    assert.strictEqual(view.disabled, false, 'Stop stays enabled');
    assert.strictEqual(view.btnText, '■ Stop', 'Stop face is preserved');
  });

  test('updateSendButton clears the badge once the composer empties', () => {
    const view = runToggle({ processing: true, text: '   ' });
    assert.strictEqual(view.hintDisplay, 'none');
    assert.strictEqual(view.hint, '', 'stale badge text must not linger');
  });

  test('an attachment counts as content, not just text', () => {
    assert.strictEqual(runToggle({ processing: true, images: 1 }).hintDisplay, '');
    assert.strictEqual(runToggle({ processing: true, video: true }).hintDisplay, '');
  });

  test('idle path is unchanged: disabled tracks content and session', () => {
    assert.strictEqual(runToggle({ processing: false, text: 'hi' }).disabled, false);
    assert.strictEqual(runToggle({ processing: false, text: '' }).disabled, true);
    assert.strictEqual(
      runToggle({ processing: false, text: 'hi', hasSession: false }).disabled,
      true,
      'no active session must still disable Send',
    );
    assert.strictEqual(runToggle({ processing: false, text: '' }).hintDisplay, 'none');
  });

  test('a missing badge element must not throw', () => {
    // queueHintEl is a getElementById result. Every other guard in this file
    // tolerates a null element; the hint must too, or a markup rename takes the
    // whole composer down.
    assert.doesNotThrow(() => runToggle({ processing: true, text: 'x', noHintElement: true }));
  });

  test('the badge element and its style really exist in the template', () => {
    // A typo here would leave the badge permanently hidden with every assertion
    // above still green, since they stub the element.
    const src = fs.readFileSync(SOURCE, 'utf8');
    assert.ok(/id="queueHint"/.test(src), '#queueHint is missing from the webview markup');
    assert.ok(/\.queue-hint\s*\{/.test(src), '.queue-hint has no CSS rule');
    assert.ok(/pointer-events:\s*none/.test(src), 'the badge must stay inert — it is a hint, not a competing control');
  });

  test('a voice insert during a turn says what to do next', () => {
    // autoSend=false means a take is only inserted. Mid-turn that insert has to
    // announce the queue path, because the visible button cancels.
    const src = fs.readFileSync(SOURCE, 'utf8');
    assert.ok(/function voiceInsertedDuringTurnHint\(/.test(src), 'voiceInsertedDuringTurnHint is missing');
    const calls = src.match(/voiceInsertedDuringTurnHint\(\)/g) || [];
    // Both insert sites: the partial-replace branch and the plain insert.
    assert.ok(calls.length >= 3, 'expected a definition plus two call sites, got ' + calls.length);
    assert.match(src, /Voice text inserted[\s\S]{0,200}press Enter to queue/, 'the notice must name the Enter path');
  });
});
