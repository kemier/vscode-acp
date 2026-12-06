import * as assert from 'assert';
import { shouldSkipCorrector } from '../voice/VoiceMemory';

suite('shouldSkipCorrector (confidence-gated selective correction)', () => {
  test('skips when dict no-op and confidence at or above threshold', () => {
    assert.strictEqual(
      shouldSkipCorrector({ dictChanged: false, minConf: 0.9, minConfidence: 0.8 }),
      true,
    );
    assert.strictEqual(
      shouldSkipCorrector({ dictChanged: false, minConf: 0.8, minConfidence: 0.8 }),
      true,
    );
  });

  test('runs when confidence below threshold', () => {
    assert.strictEqual(
      shouldSkipCorrector({ dictChanged: false, minConf: 0.79, minConfidence: 0.8 }),
      false,
    );
  });

  test('runs when dictionary changed', () => {
    assert.strictEqual(
      shouldSkipCorrector({ dictChanged: true, minConf: 0.99, minConfidence: 0.8 }),
      false,
    );
  });

  test('never skips when confidence unknown (older gateway)', () => {
    assert.strictEqual(
      shouldSkipCorrector({ dictChanged: false, minConf: undefined, minConfidence: 0.8 }),
      false,
    );
  });
});