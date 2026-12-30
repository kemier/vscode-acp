import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Restored Cursor/Grok grep rows were saved with the pattern or the last path
 * segment as the title. The webview re-resolves titles at render time, so the
 * inlined recovery has to rebuild those rows from rawInput.
 */
suite('webview search tool titles', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../../src/ui/ChatWebviewProvider.ts'), 'utf8');

  function extract(signature: string): string {
    const start = src.indexOf(signature);
    assert.ok(start >= 0, `${signature} not found in ChatWebviewProvider.ts`);
    let depth = 0;
    for (let i = start; i < src.length; i++) {
      if (src[i] === '{') {
        depth++;
      } else if (src[i] === '}' && --depth === 0) {
        return src.slice(start, i + 1);
      }
    }
    throw new Error(`unbalanced braces while extracting ${signature}`);
  }

  const helpers = [
    'function pathFromToolRawInput(rawInput) {',
    'function searchScopeFromToolRawInput(rawInput) {',
    'function isFindSearchKind(toolName, title) {',
    'function formatSearchStubTitle(toolName, title, rawInput, locations) {',
    'function searchPatternFromRawInput(rawInput) {',
    'function listTargetFromRawInput(rawInput) {',
    'function isSearchToolRawInput(rawInput) {',
    'function formatSearchTitleFromRawInput(rawInput, locations) {',
    'function unquoteToolTitle(title) {',
    'function searchTitleAlreadyDescribes(title, rawInput) {',
    'function recoverSearchToolTitle(title, rawInput, locations) {',
  ].map(extract).join('\n');

  const recover = new Function(
    'title',
    'rawInput',
    'locations',
    `${helpers}\nreturn recoverSearchToolTitle(title, rawInput, locations);`,
  ) as (title: string, rawInput: unknown, locations?: unknown) => string;

  test('rebuilds a basename-only grep title', () => {
    assert.strictEqual(
      recover('src', {
        pattern: 'isCursorStubToolTitle',
        path: '/Users/zaedinzeng/projects/vscode-acp/src',
      }),
      'Grep "isCursorStubToolTitle" /Users/zaedinzeng/projects/vscode-acp/src',
    );
  });

  test('rebuilds a pattern-only grep title', () => {
    const pattern = 'startsWith\\("\'"\\)|stripShellPrefix';
    assert.strictEqual(
      recover(pattern, {
        pattern,
        path: '/Users/zaedinzeng/projects/vscode-acp/src/test',
      }),
      `Grep ${JSON.stringify(pattern)} /Users/zaedinzeng/projects/vscode-acp/src/test`,
    );
  });

  test('rebuilds the unwrapped List title', () => {
    assert.strictEqual(
      recover('List ', {
        pattern: "'List '",
        path: '/Users/zaedinzeng/projects/vscode-acp/dist/extension.js',
      }),
      'Grep "\'List \'" /Users/zaedinzeng/projects/vscode-acp/dist/extension.js',
    );
  });

  test('rewrites a lowercase grep title to match the other verbs', () => {
    assert.strictEqual(
      recover('grep "isCursorStubToolTitle" /Users/zaedinzeng/projects/vscode-acp/src', {
        pattern: 'isCursorStubToolTitle',
        path: '/Users/zaedinzeng/projects/vscode-acp/src',
      }),
      'Grep "isCursorStubToolTitle" /Users/zaedinzeng/projects/vscode-acp/src',
    );
    assert.strictEqual(
      recover('Grep "isCursorStubToolTitle" /Users/zaedinzeng/projects/vscode-acp/src', {
        pattern: 'isCursorStubToolTitle',
        path: '/Users/zaedinzeng/projects/vscode-acp/src',
      }),
      '',
    );
  });

  test('leaves a descriptive list title alone', () => {
    assert.strictEqual(
      recover('List `/tmp/src`', { target_directory: '/tmp/src' }),
      '',
    );
  });

  test('does not rewrite a read path', () => {
    assert.strictEqual(recover('b.ts', { path: '/a/b.ts' }), '');
  });
});
