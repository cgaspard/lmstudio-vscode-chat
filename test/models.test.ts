import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelDisambiguator, modelIdentity, pickModel, servedWindow } from '../src/core/models';

const M = (id: string, loaded = false) => ({ id, loaded });

test('pickModel honors preference order, skipping ones that no longer exist', () => {
  assert.equal(pickModel(['a', 'b'], [M('b'), M('c')]), 'b'); // a is gone, b wins
  assert.equal(pickModel(['c', 'b'], [M('b'), M('c')]), 'c'); // first match wins
});

test('pickModel falls back to a loaded model, then the first available', () => {
  assert.equal(pickModel(['gone'], [M('a'), M('b', true)]), 'b'); // prefer the loaded one
  assert.equal(pickModel(['gone'], [M('a'), M('b')]), 'a'); // else first
});

test('pickModel skips empty / null / undefined preferences', () => {
  assert.equal(pickModel([null, undefined, '', 'a'], [M('a')]), 'a');
  assert.equal(pickModel(['', '  '], [M('x')]), 'x'); // whitespace-only isn't a real id match
});

test('pickModel returns undefined when there are no models', () => {
  assert.equal(pickModel(['a'], []), undefined);
  assert.equal(pickModel([], []), undefined);
});

test('modelDisambiguator returns null when the name is unique', () => {
  const all = [
    { id: 'a', name: 'qwen-27b', publisher: 'unsloth' },
    { id: 'b', name: 'gemma-31b', publisher: 'google' },
  ];
  assert.equal(modelDisambiguator(all[0], all), null);
});

test('modelDisambiguator uses publisher when namesakes differ by publisher', () => {
  const all = [
    { id: 'lmstudio-community/qwen-27b', name: 'qwen-27b', publisher: 'lmstudio-community' },
    { id: 'unsloth/qwen-27b', name: 'qwen-27b', publisher: 'unsloth' },
  ];
  assert.equal(modelDisambiguator(all[0], all), 'lmstudio-community');
  assert.equal(modelDisambiguator(all[1], all), 'unsloth');
});

test('modelDisambiguator falls back to the id when name AND publisher collide', () => {
  // The real case: a bare id and a publisher-prefixed id, both from unsloth.
  const all = [
    { id: 'qwen3.6-27b-mlx', name: 'qwen3.6-27b-mlx', publisher: 'unsloth' },
    { id: 'unsloth/qwen3.6-27b-mlx', name: 'qwen3.6-27b-mlx', publisher: 'unsloth' },
  ];
  assert.equal(modelDisambiguator(all[0], all), 'qwen3.6-27b-mlx');
  assert.equal(modelDisambiguator(all[1], all), 'unsloth/qwen3.6-27b-mlx');
});

test('modelDisambiguator handles missing publisher (falls back to id on collision)', () => {
  const all = [
    { id: 'x/m', name: 'm' },
    { id: 'y/m', name: 'm' },
  ];
  // no publisher on either → same (empty) publisher → id distinguishes
  assert.equal(modelDisambiguator(all[0], all), 'x/m');
  assert.equal(modelDisambiguator(all[1], all), 'y/m');
});

test('modelIdentity joins present fields and skips blanks', () => {
  assert.equal(
    modelIdentity({ publisher: 'unsloth', format: 'MLX', quantization: '8bit' }),
    'unsloth · MLX · 8bit',
  );
  assert.equal(modelIdentity({ format: 'GGUF', quantization: 'Q8_0' }), 'GGUF · Q8_0');
  assert.equal(modelIdentity({ publisher: 'google' }), 'google');
  assert.equal(modelIdentity({}), '');
});

// #20: servers that are not LM Studio report their window in their own field.
test('servedWindow: Strata / llama.cpp meta.n_ctx is the running window', () => {
  assert.deepEqual(servedWindow({ id: 'qwen', meta: { n_ctx: 65536 } }), { loaded: 65536, max: 65536 });
  assert.deepEqual(servedWindow({ id: 'qwen', meta: { n_ctx: 8192, n_ctx_train: 131072 } }), { loaded: 8192, max: 131072 });
});

test('servedWindow: vLLM max_model_len and generic context_length', () => {
  assert.deepEqual(servedWindow({ id: 'm', max_model_len: 32768 }), { loaded: 32768, max: 32768 });
  assert.deepEqual(servedWindow({ id: 'm', context_length: '16384' }), { loaded: 16384, max: 16384 });
  assert.deepEqual(servedWindow({ id: 'm', context_length: 16384, max_context_length: 262144 }), { loaded: 16384, max: 262144 });
});

test("servedWindow: llama.cpp /props when the model entry has nothing", () => {
  assert.deepEqual(servedWindow({ id: 'm' }, { default_generation_settings: { n_ctx: 40960 } }), { loaded: 40960, max: 40960 });
});

// #20 follow-up: llama-server --parallel N splits its window into N slots, so
// one request gets a slot's share. The total in meta.n_ctx would overstate it.
test('servedWindow: a llama.cpp slot share from /props wins over the total (#20)', () => {
  const entry = { id: 'qwen', meta: { n_ctx: 262144, n_ctx_train: 262144 } };
  assert.deepEqual(servedWindow(entry, { default_generation_settings: { n_ctx: 65536 }, total_slots: 4 }), { loaded: 65536, max: 262144 });
  assert.deepEqual(servedWindow({ id: 'm' }, { n_ctx: 131072, total_slots: 2 }), { loaded: 65536, max: 65536 });
  // A /props window larger than what the entry reports does not raise it.
  assert.deepEqual(servedWindow({ id: 'm', meta: { n_ctx: 8192 } }, { default_generation_settings: { n_ctx: 32768 } }), { loaded: 8192, max: 8192 });
});

test('servedWindow: nothing reported, nothing invented', () => {
  assert.deepEqual(servedWindow({ id: 'm' }), {});
  assert.deepEqual(servedWindow({ id: 'm', meta: { n_ctx: 0 }, context_length: 'n/a' }), {});
});
