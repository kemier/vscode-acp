import * as assert from 'assert';
import * as http from 'http';
import { AddressInfo } from 'net';
import { transcribeWavBytes, SttConfig } from '../voice/SttClient';
import { buildSilentWav } from '../voice/SttClient';

/**
 * Dictation STT must forward the take's W3C traceparent. asr-gateway joins
 * only when that header is present; without it each partial would stay
 * untraced even after vscode-acp opens a dictate-prompt root.
 */
suite('SttClient dictation trace headers', () => {
  test('transcribeWavBytes forwards extra headers to the STT endpoint', async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'ok' }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const cfg: SttConfig = {
      endpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
      model: 'whisper-1',
      apiKey: '',
      language: '',
      prompt: '',
      timeoutMs: 5000,
    };
    try {
      const text = await transcribeWavBytes(buildSilentWav(40), cfg, 5000, {
        traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01',
        'x-session-id': 's-dict',
        'x-user-id': 'zaedinzeng',
      });
      assert.strictEqual(text, 'ok');
      assert.strictEqual(seen.length, 1);
      assert.strictEqual(seen[0].traceparent, '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
      assert.strictEqual(seen[0]['x-session-id'], 's-dict');
      assert.strictEqual(seen[0]['x-user-id'], 'zaedinzeng');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
