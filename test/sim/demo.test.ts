import { stripVTControlCharacters } from 'node:util';
import { expect, it } from 'vitest';
import { runDemo } from '../../src/sim/demo.js';
import { painter } from '../../src/text/terminal.js';

async function play(colour: boolean) {
  const lines: string[] = [];
  const result = await runDemo((line) => lines.push(line), painter(colour), 'node dist/main.js');
  return { result, text: lines.join('\n') };
}

it('tells the whole story, the same way every time, and says it is simulated', { timeout: 60_000 }, async () => {
  const [first, coloured] = await Promise.all([play(false), play(true)]);
  expect(coloured.text).toContain('\u001b[32m');
  expect(stripVTControlCharacters(coloured.text)).toBe(first.text);
  expect(first.result.states).toEqual({
    'aws_db_instance.orders': 'verified',
    'aws_instance.api': 'reverted',
    'module.service["checkout"].aws_instance.this +1': 'verified',
    'aws_ebs_volume.uploads': 'verified',
  });
  expect(first.text.split('\n')[1]).toMatch(/^SIMULATED/);
  expect(first.text).toContain('(missing-memory-metric)');
  expect(first.text).toContain('-service_instance_type = "m6i.xlarge"\n    +service_instance_type = "m6i.large"');
  // Recovery is measured, not assumed: smaller, overloaded, then below the limit again.
  const [before, smaller, grown, reverted] = [...first.text.matchAll(/^ {4}\w.* (\d+)%$/gm)].map((m) => Number(m[1]));
  expect(smaller).toBeGreaterThan(before!);
  expect(grown).toBeGreaterThan(64);
  expect(reverted).toBeLessThan(64);
  expect(first.text).not.toContain('\u001b');
  expect(first.text.split('\n').at(-1)).toContain('node dist/main.js scan --help');
});
