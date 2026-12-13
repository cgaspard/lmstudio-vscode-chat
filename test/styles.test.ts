import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'styles.css'), 'utf8');

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string | undefined {
  const esc = selector.replace(/[.*+?^${}()|[\]\\>]/g, '\\$&');
  return css.match(new RegExp(`(?:^|\\n)${esc}\\s*\\{([^}]*)\\}`))?.[1];
}

test('transcript items never shrink, so compaction chips keep their label (#33)', () => {
  // .messages is a scrolling flex column; the compaction chip has overflow:
  // hidden, which drops its content-based minimum height. Without this rule a
  // long chat squeezed every chip to its 2px border: a stack of dashed lines.
  const messages = rule('.messages');
  assert.match(messages ?? '', /display:\s*flex/, '.messages is a flex container');
  assert.match(rule('.messages > *') ?? '', /flex-shrink:\s*0/);
});
