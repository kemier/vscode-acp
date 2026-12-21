import * as assert from 'assert';
import {
  imageSupportFromProxyModels,
  isAgentCliAgent,
  proxyModelsUrl,
} from '../core/modelImageSupport';

suite('Agent CLI image support from the proxy model list', () => {
  test('Agent CLI names are recognized', () => {
    assert.strictEqual(isAgentCliAgent('Agent CLI'), true);
    assert.strictEqual(isAgentCliAgent('agent-cli-acp'), true);
    assert.strictEqual(isAgentCliAgent('Claude Code'), false);
    assert.strictEqual(isAgentCliAgent(undefined), false);
  });

  test('a model is image-capable only when input_modalities includes image', () => {
    const map = imageSupportFromProxyModels({
      data: [
        { id: 'qwen4-35b-a3b-ud-q4_k_xl', input_modalities: ['text', 'image'] },
        { id: 'deepseek-v4-pro', input_modalities: ['text'] },
        { id: 'qwen38-4b' },
      ],
    });
    assert.strictEqual(map.get('qwen4-35b-a3b-ud-q4_k_xl'), true);
    assert.strictEqual(map.get('deepseek-v4-pro'), false);
    assert.strictEqual(map.get('qwen38-4b'), false);
  });

  test('a response without a data array is rejected', () => {
    assert.throws(() => imageSupportFromProxyModels({ models: [] }), /data array/);
  });

  test('models URL strips a trailing slash on the base', () => {
    assert.strictEqual(proxyModelsUrl('http://127.0.0.1:8317/v1/'), 'http://127.0.0.1:8317/v1/models');
  });
});
