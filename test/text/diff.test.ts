import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { merge3, unifiedDiff } from '../../src/text/diff.js';

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join('');

describe('unifiedDiff', () => {
  it('shows a change with three lines around it, the way git does', () => {
    const before = lines(9);
    expect(unifiedDiff('a.tf', before, before.replace('line 5', 'LINE 5'))).toBe(
      [
        '--- a/a.tf',
        '+++ b/a.tf',
        '@@ -2,7 +2,7 @@',
        ' line 2',
        ' line 3',
        ' line 4',
        '-line 5',
        '+LINE 5',
        ' line 6',
        ' line 7',
        ' line 8',
        '',
      ].join('\n'),
    );
  });

  it('separates distant changes and joins close ones', () => {
    const before = lines(30);
    const far = before.replace('line 3\n', 'x\n').replace('line 25\n', 'y\n');
    const near = before.replace('line 3\n', 'x\n').replace('line 9\n', 'y\n');
    expect(unifiedDiff('a', before, far).match(/^@@/gm)).toHaveLength(2);
    expect(unifiedDiff('a', before, near).match(/^@@/gm)).toHaveLength(1);
  });

  it('marks a missing final newline', () => {
    expect(unifiedDiff('a', 'x\ny', 'x\nz')).toBe(
      '--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n x\n-y\n\\ No newline at end of file\n+z\n\\ No newline at end of file\n',
    );
    expect(unifiedDiff('a', 'x', 'x\n')).toContain('-x\n\\ No newline at end of file\n+x\n');
  });

  it('is empty when nothing changed', () => {
    expect(unifiedDiff('a', 'x\n', 'x\n')).toBe('');
  });
});

describe('merge3', () => {
  it('keeps changes from both sides', () => {
    const base = lines(9);
    const ours = base.replace('line 2', 'ours');
    const theirs = base.replace('line 7\n', 'theirs\nadded\n');
    expect(merge3(base, ours, theirs)).toBe(ours.replace('line 7\n', 'theirs\nadded\n'));
  });

  it('refuses when both sides touch the same or neighbouring lines, unless they agree', () => {
    const base = lines(5);
    expect(merge3(base, base.replace('line 3', 'a'), base.replace('line 3', 'b'))).toBeNull();
    expect(merge3(base, base.replace('line 3', 'a'), base.replace('line 4', 'b'))).toBeNull();
    const same = base.replace('line 3', 'a');
    expect(merge3(base, same, same)).toBe(same);
  });

  it('applies any change on one side beside an unrelated change on the other', async () => {
    const text = fc.array(fc.constantFrom('a\n', 'b\n', 'c\n'), { maxLength: 12 }).map((parts) => parts.join(''));
    await fc.assert(
      fc.property(text, text, (base, changed) => {
        const [start, edited] = [`x\ny\n${base}`, `x\ny\n${changed}`];
        expect(merge3(start, `X\ny\n${base}`, edited)).toBe(`X\ny\n${changed}`);
        expect(merge3(start, edited, start)).toBe(edited);
      }),
    );
  });
});
