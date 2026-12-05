import * as assert from 'node:assert';
import { openPanel, post, posted, keydown, setInput, attr, text } from './helpers';

describe('composer: IME composition', function () {
  this.timeout(30000);

  before(async () => {
    await openPanel();
    await post({
      type: 'init', models: [], currentModel: null, agent: 'build', cwd: '/tmp',
      serverReady: true, lmStudioConnected: true, minContext: 32768, defaultEffort: 'auto',
    } as never);
  });

  after(async () => {
    await setInput('');
    await post({ type: 'busy', busy: false });
  });

  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    it(`keeps Enter and Alt+Enter in the composer (${JSON.stringify(composition)})`, async () => {
      const before = (await posted('send')).length;
      await setInput('日本語');
      await keydown('Enter', composition);
      await keydown('Enter', { ...composition, altKey: true });
      assert.strictEqual((await posted('send')).length, before);
      assert.strictEqual(await attr('#input', 'value'), '日本語');
    });
  }

  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    it(`leaves slash-menu keys to the IME (${JSON.stringify(composition)})`, async () => {
      await setInput('/');
      const active = await text('#slash-menu .active');
      assert.ok(active);
      for (const key of ['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape']) {
        await keydown(key, composition);
        assert.strictEqual(await attr('#input', 'value'), '/');
        assert.strictEqual(await text('#slash-menu .active'), active);
        assert.doesNotMatch(String(await attr('#slash-menu', 'class')), /hidden/);
      }
      await setInput('');
    });
  }

  it('sends normally after composition ends', async () => {
    const before = (await posted('send')).length;
    await setInput('日本語');
    await keydown('Enter');
    const sends = (await posted('send')).slice(before);
    assert.strictEqual(sends.length, 1);
    assert.strictEqual(sends[0].text, '日本語');
  });
});
