import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * A still-running tool must keep its spinner when a sibling tool starts.
 *
 * Cursor/Grok can emit several tool_call frames in one batch. On 2026-12-31
 * get_command_or_subagent_output was waiting on a background uv install, and
 * two Read calls in the same batch finished immediately. The wait row showed a
 * check because addToolCall treated the next tool as proof the previous tool
 * had finished. The wire completed the wait about five minutes later.
 *
 * Tool rows follow tool_call_update. promptEnd still settles any spinner that
 * never received a terminal status.
 */

const SOURCE = path.resolve(__dirname, '../../src/ui/ChatWebviewProvider.ts');

suite('parallel tool spinners', () => {
  const src = fs.readFileSync(SOURCE, 'utf8');

  test('starting another tool, thought, or message does not complete in-flight tools', () => {
    assert.strictEqual(
      src.includes('completeInFlightToolCalls'),
      false,
      'in-flight tools must stay spinning until their own terminal update',
    );
  });

  test('promptEnd still settles tools that never received a terminal status', () => {
    const start = src.indexOf("case 'promptEnd':");
    assert.ok(start >= 0, 'promptEnd handler not found');
    const end = src.indexOf("\n     case '", start + 1);
    assert.ok(end > start, 'promptEnd handler end not found');
    const handler = src.slice(start, end);
    assert.ok(
      handler.includes("_iconEl.className = 'tc-icon completed'"),
      'promptEnd must still complete leftover spinners',
    );
  });
});
