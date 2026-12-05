import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeNewApiKey, resolveApiKeyEdit, retargetSettingUrl } from '../src/core/servers';

test('resolveApiKeyEdit keeps the stored key when the edit is undefined or blank', () => {
  assert.deepEqual(resolveApiKeyEdit(undefined), { kind: 'keep' });
  assert.deepEqual(resolveApiKeyEdit(''), { kind: 'keep' });
  assert.deepEqual(resolveApiKeyEdit('   '), { kind: 'keep' });
});

test('resolveApiKeyEdit removes only on an explicit null', () => {
  assert.deepEqual(resolveApiKeyEdit(null), { kind: 'remove' });
});

test('resolveApiKeyEdit sets a trimmed replacement key', () => {
  assert.deepEqual(resolveApiKeyEdit('sk-abc'), { kind: 'set', value: 'sk-abc' });
  assert.deepEqual(resolveApiKeyEdit('  sk-abc  '), { kind: 'set', value: 'sk-abc' });
});

test('normalizeNewApiKey treats blank input as no key', () => {
  assert.equal(normalizeNewApiKey(undefined), undefined);
  assert.equal(normalizeNewApiKey(''), undefined);
  assert.equal(normalizeNewApiKey('   '), undefined);
  assert.equal(normalizeNewApiKey(' sk-x '), 'sk-x');
});

test('retargetSettingUrl moves only the servers still on the old setting URL (#9)', () => {
  const servers = [
    { id: 'a', url: 'http://10.0.0.5:1234/v1' },
    { id: 'b', url: 'http://gpu-box:1234/v1' },
  ];
  assert.deepEqual(retargetSettingUrl(servers, 'http://10.0.0.5:1234/v1', 'http://10.0.0.9:1234/v1'), [
    { id: 'a', url: 'http://10.0.0.9:1234/v1' },
    { id: 'b', url: 'http://gpu-box:1234/v1' },
  ]);
});

test('retargetSettingUrl leaves the list alone when nothing matches', () => {
  const servers = [{ id: 'a', url: 'http://gpu-box:1234/v1' }];
  assert.equal(retargetSettingUrl(servers, 'http://10.0.0.5:1234/v1', 'http://10.0.0.9:1234/v1'), servers);
  assert.equal(retargetSettingUrl(servers, '', 'http://10.0.0.9:1234/v1'), servers);
  assert.equal(retargetSettingUrl(servers, 'http://gpu-box:1234/v1', 'http://gpu-box:1234/v1'), servers);
});
