import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { REFUSAL_CODES } from '../../src/core/types.js';

it('documents every refusal code, and no other', () => {
  const text = readFileSync(new URL('../../docs/rules.md', import.meta.url), 'utf8');
  const section = text.split('## Refusal codes')[1]!.split('\n## ')[0]!;
  const documented = [...section.matchAll(/^\| `([\w-]+)` \|/gm)].map((match) => match[1]!);
  expect(documented.toSorted()).toEqual(REFUSAL_CODES.toSorted());
});
