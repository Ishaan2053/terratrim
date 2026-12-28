import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { FileSet, SourceEdit } from '../../src/core/types.js';
import { applyEdits, planRevert, wouldConflict } from '../../src/terraform/edit.js';
import { merge3 } from '../../src/text/diff.js';

const files = (text: string): FileSet => new Map([['main.tf', text]]);
const replace = (text: string, from: string, to: string, nth = 0): SourceEdit => {
  let start = text.indexOf(from);
  for (let i = 0; i < nth; i++) start = text.indexOf(from, start + 1);
  return { file: 'main.tf', start, end: start + from.length, replacement: to };
};

describe('applyEdits', () => {
  it('applies unordered edits against original offsets and returns changed files only', () => {
    const base = new Map([...files('a b c'), ['other.tf', 'x'], ['same.tf', 'y']]);
    const same = { file: 'same.tf', start: 0, end: 1, replacement: 'y' };
    const out = applyEdits(base, [replace('a b c', 'c', 'CCC'), replace('a b c', 'a', ''), same]);
    expect([...out]).toEqual([['main.tf', ' b CCC']]);
  });

  it('keeps insertions at one place in the given order', () => {
    const insert = (replacement: string) => ({ file: 'main.tf', start: 1, end: 1, replacement });
    expect(applyEdits(files('ab'), [insert('1'), insert('2')]).get('main.tf')).toBe('a12b');
  });

  it('rejects edits that cannot be right', () => {
    const edit = (start: number, end: number, file = 'main.tf') => ({ file, start, end, replacement: 'x' });
    expect(() => applyEdits(files('abcd'), [edit(0, 2), edit(1, 3)])).toThrow(/Overlapping/);
    expect(() => applyEdits(files('abcd'), [edit(3, 9)])).toThrow(/outside/);
    expect(() => applyEdits(files('abcd'), [edit(0, 1, 'gone.tf')])).toThrow(/no such file/);
  });
});

const web = 'resource "aws_instance" "web" {\n  instance_type = "m5.xlarge"\n}\n';
const db = 'resource "aws_instance" "db" {\n  instance_type = "m5.xlarge"\n}\n';
const edited = web.replace('m5.xlarge', 'm5.large');
const editWeb = [replace(web + db, 'm5.xlarge', 'm5.large')];
const revert = (head: string, base = web + db, edits = editWeb) =>
  planRevert(files(base), edits, files(head))?.get('main.tf') ?? null;

describe('planRevert', () => {
  it('restores the original when nothing else happened', () => {
    expect(revert(edited + db)).toBe(web + db);
  });

  it('keeps later unrelated work, even when the block itself moved', () => {
    const extra = `# note with { and "\nlocals {\n  a = "\${lookup({}, "}")}"\n}\n`;
    const grown = edited.replace('}\n', '  ami = "x"\n}\n');
    expect(revert(extra + db + grown)).toBe(extra + db + web.replace('}\n', '  ami = "x"\n}\n'));
  });

  it('is not fooled by the same line in another block', () => {
    const smallDb = db.replace('m5.xlarge', 'm5.large');
    expect(revert(edited + smallDb)).toBe(web + smallDb);
    expect(revert(edited.replace('m5.large', 'm5.2xlarge') + smallDb)).toBeNull();
    expect(revert(smallDb)).toBeNull();
  });

  it('tells blocks apart without relying on indentation', () => {
    const flat = (text: string) => text.replaceAll('  instance', 'instance');
    const base = flat(web + db);
    const edits = [replace(base, 'm5.xlarge', 'm5.large')];
    const head = flat(edited.replace('m5.large', 'c5.large') + db.replace('m5.xlarge', 'm5.large'));
    expect(revert(head, base, edits)).toBeNull();
  });

  it('gives up when the edited line changed, was reverted, or its file is gone', () => {
    expect(revert(edited.replace('m5.large"', 'm5.large" # why') + db)).toBeNull();
    expect(revert(web + db)).toBeNull();
    expect(planRevert(files(web + db), editWeb, new Map())).toBeNull();
  });

  it('gives up when the place is ambiguous', () => {
    expect(revert(edited + edited)).toBeNull();
    const base = 'x = [{\n  a = 1\n}, {\n  a = 2\n}]\n';
    expect(revert(`# moved\n${base.replace('2', '1')}`, base, [replace(base, '2', '1')])).toBeNull();
  });

  it('removes inserted lines together with the literal they came with', () => {
    const base = 'resource "aws_ebs_volume" "d" {\r\n  type = "gp2"\r\n  size = 9\r\n}\r\n';
    const end = base.indexOf('\r\n  size');
    const edits = [{ file: 'main.tf', start: end, end, replacement: '\r\n  iops = 4000' }, replace(base, 'gp2', 'gp3')];
    const after = applyEdits(files(base), edits).get('main.tf') ?? '';
    expect(revert(`# top\r\n${after}`, base, edits)).toBe(`# top\r\n${base}`);
    expect(revert(after.replace('4000', '5000'), base, edits)).toBeNull();
    expect(revert(after.replace('  iops', '  tags = {}\r\n  iops'), base, edits)).toBeNull();
    // A checkout that normalised line endings is still the same change.
    expect(revert(`# top\n${after.replaceAll('\r\n', '\n')}`, base, edits)).toBe(
      `# top\n${base.replaceAll('\r\n', '\n')}`,
    );
  });

  it('is all or nothing across files', () => {
    const base = new Map([
      ['a.tfvars', 'size = "big"'],
      ['b.tfvars', 'size = "big"'],
    ]);
    const edits = ['a.tfvars', 'b.tfvars'].map((file) => ({ file, start: 8, end: 11, replacement: 'small' }));
    const head = new Map([
      ['a.tfvars', 'x = 1\nsize = "small"'],
      ['b.tfvars', 'size = "medium"'],
    ]);
    expect(planRevert(base, edits, head)).toBeNull();
    expect([...(planRevert(base, edits, new Map([...head, ['b.tfvars', 'size = "small"']])) ?? [])]).toEqual([
      ['a.tfvars', 'x = 1\nsize = "big"'],
      ['b.tfvars', 'size = "big"'],
    ]);
  });

  it('survives heredocs that contain brackets and look like code', () => {
    const doc = 'locals {\n  s = <<-EOT\n    } instance_type = "\n    EOT\n}\n';
    expect(revert(doc + edited + db)).toBe(doc + web + db);
  });

  it('undoes exactly the edit for any unrelated lines around the blocks', () => {
    const noise = fc
      .array(fc.constantFrom('# c {', 'locals {\n  z = "}"\n}', '', '/* "\n{ */', 'provider "aws" {}'), {
        maxLength: 6,
      })
      .map((lines) => lines.map((line) => `${line}\n`).join(''));
    fc.assert(
      fc.property(noise, noise, noise, fc.boolean(), (a, b, c, swap) => {
        const build = (block: string) => (swap ? a + db + b + block + c : a + block + b + db + c);
        expect(revert(build(edited))).toBe(build(web));
      }),
    );
  });
});

describe('wouldConflict', () => {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `  k${i} = "big"\n`).join('');
  const map = `sizes = {\n${lines(6)}}\n`;
  const entry = (text: string, key: number) => ({
    files: files(text),
    edits: [replace(text, `k${key} = "big"`, `k${key} = "small"`)],
  });

  it('needs one unchanged line in between', () => {
    const others = [0, 1, 2, 3, 4, 5].filter((key) => wouldConflict(files(map), entry(map, 2), entry(map, key)));
    expect(others).toEqual([1, 2, 3]);
  });

  it('compares changes to different versions where they are now', () => {
    const later = `# one\n# two\n${map}`;
    expect(wouldConflict(files(later), entry(later, 2), entry(map, 3))).toBe(true);
    expect(wouldConflict(files(later), entry(map, 2), entry(later, 3))).toBe(true);
    // Line numbers alone would take these two for neighbours.
    expect(wouldConflict(files(later), entry(later, 2), entry(map, 5))).toBe(false);
  });

  it('ignores a change whose lines are gone, and other files', () => {
    const later = map.replace('k3 = "big"', 'k3 = "huge"');
    expect(wouldConflict(files(later), entry(later, 2), entry(map, 3))).toBe(false);
    const both = new Map([...files(map), ['other.tf', map]]);
    const other = { files: both, edits: [{ ...entry(map, 2).edits[0]!, file: 'other.tf' }] };
    expect(wouldConflict(both, entry(map, 2), other)).toBe(false);
  });

  it('agrees with a three-way merge by line', () => {
    const keys = fc.uniqueArray(fc.integer({ min: 0, max: 11 }), { minLength: 1, maxLength: 3 });
    fc.assert(
      fc.property(keys, keys, (one, other) => {
        const text = lines(12);
        const change = (wanted: number[], to: string) => ({
          files: files(text),
          edits: wanted.map((key) => replace(text, `k${key} = "big"`, `k${key} = "${to}"`)),
        });
        const [a, b] = [change(one, 'small'), change(other, 'tiny')];
        const [left, right] = [a, b].map((item) => applyEdits(item.files, item.edits).get('main.tf')!);
        expect(wouldConflict(files(text), a, b)).toBe(merge3(text, left!, right!) === null);
      }),
    );
  });
});
