import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { askOracle, askOurs, hasGo } from './oracle.js';
import { damaged, program } from './programs.js';

const required = process.env['REQUIRE_HCL_ORACLE'] === '1';
const available = hasGo();
const skip = !available && !required;
const note = skip ? ' (SKIPPED: Go is not installed)' : '';

// Fixed so a failure can be repeated. Raise HCL_RUNS and change HCL_SEED to search further.
const seed = Number(process.env['HCL_SEED'] ?? 1);
const numRuns = Number(process.env['HCL_RUNS'] ?? 1500);

const fixtures = new URL('./fixtures/', import.meta.url);

describe.skipIf(skip)(`against the HashiCorp HCL parser${note}`, () => {
  it('gives the same tree for every fixture and generated program, and rejects the same input', {
    timeout: 300_000,
  }, async () => {
    const names = readdirSync(fixtures);
    const texts = [
      ...names.map((name) => readFileSync(new URL(name, fixtures), 'utf8')),
      ...(await fc.sample(program, { seed, numRuns })),
      ...(await fc.sample(damaged, { seed, numRuns })),
    ];
    const theirs = askOracle(texts);
    expect(theirs).toHaveLength(texts.length);

    names.forEach((name, i) => {
      expect(theirs[i]!.error, `${name} must be valid HCL`).toBeNull();
    });
    // Guards against a generator that drifts into producing only one kind of input.
    const accepted = theirs.filter((t) => t.error === null).length;
    expect(accepted).toBeGreaterThan(texts.length / 5);
    expect(texts.length - accepted).toBeGreaterThan(texts.length / 5);

    const mismatches = texts.flatMap((text, i) => {
      // HashiCorp's parser rejects exponents near 2^31, where Go's big.Float overflows. We call them opaque.
      if (/\d[eE][+-]?\d{9}/.test(text)) return [];
      const ours = askOurs(text);
      const expected = theirs[i]!;
      const same = (ours.error === null) === (expected.error === null) && isDeepStrictEqual(ours.body, expected.body);
      return same ? [] : [{ text, ours, theirs: expected }];
    });
    mismatches.sort((a, b) => a.text.length - b.text.length);
    expect(mismatches.length, JSON.stringify(mismatches.slice(0, 5), null, 1)).toBe(0);
  });
});
