// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import { describe, expect, it } from 'vitest';
import { type Expression, HclSyntaxError, parseHcl } from '../../src/hcl/index.js';

/** The value of `a` in `a = <source>`. */
function value(source: string): Expression {
  const { attributes } = parseHcl('t.tf', `a = ${source}\n`).body;
  expect(attributes).toHaveLength(1);
  return attributes[0]!.value;
}

function errorAt(source: string): { line: number; column: number; message: string } {
  try {
    parseHcl('dir/t.tf', source);
  } catch (error) {
    if (error instanceof HclSyntaxError) {
      expect(error.message.startsWith(`dir/t.tf:${error.line}:${error.column}: `)).toBe(true);
      return { line: error.line, column: error.column, message: error.message };
    }
    throw error;
  }
  throw new Error(`accepted: ${source.slice(0, 80)}`);
}

const paths = (e: Expression) => e.references.map((r) => `${r.path.join('.')}${r.complete ? '' : '…'}`);

describe('offsets', () => {
  it('can be used to replace a value after a BOM, CRLF and characters outside the BMP', () => {
    const text =
      '\uFEFF# 😀\r\nresource "aws_instance" "é😀" {\r\n  tag  = "😀"\r\n  size = "m7g.xlarge" # 😀\r\n}\r\n';
    const file = parseHcl('t.tf', text);
    const block = file.body.blocks[0]!;
    const size = block.body.attributes[1]!;
    const cut = ({ start, end }: { start: number; end: number }) => text.slice(start, end);

    expect(file.text).toBe(text);
    expect(file.body.range).toEqual({ start: 1, end: text.length });
    expect(block.labels).toEqual(['aws_instance', 'é😀']);
    expect(cut(block.range)).toBe(text.slice(text.indexOf('resource'), text.indexOf('}') + 1));
    expect(cut(block.body.range)).toBe('\r\n  tag  = "😀"\r\n  size = "m7g.xlarge" # 😀\r\n');
    expect(cut(size.nameRange)).toBe('size');
    expect(cut(size.range)).toBe('size = "m7g.xlarge"');
    expect(cut(size.value.range)).toBe('"m7g.xlarge"');
  });

  it('gives the interior of one-line and empty blocks', () => {
    const text = 'a { b = 1 }\nc {}\n';
    const [a, c] = parseHcl('t.tf', text).body.blocks;
    expect(text.slice(a!.body.range.start, a!.body.range.end)).toBe(' b = 1 ');
    expect(c!.body.range).toEqual({ start: 15, end: 15 });
  });
});

describe('structure', () => {
  it('keeps nested blocks, bare and quoted labels, and source order', () => {
    const { body } = parseHcl('t.tf', 'z = 1\nvariable x "y" {\n  b {\n    c = 2\n  }\n  b {}\n}\na = 3');
    expect(body.attributes.map((a) => a.name)).toEqual(['z', 'a']);
    expect(body.blocks[0]).toMatchObject({ type: 'variable', labels: ['x', 'y'] });
    expect(body.blocks[0]!.body.blocks.map((b) => b.body.attributes.length)).toEqual([1, 0]);
  });

  it('accepts an empty file, and one with only a BOM or a comment', () => {
    for (const text of ['', '\uFEFF', '# hi', '/* hi */', '\r\n\r\n']) {
      expect(parseHcl('t.tf', text).body).toMatchObject({ attributes: [], blocks: [] });
    }
  });
});

describe('expressions', () => {
  it('unescapes plain strings', () => {
    expect(value(String.raw`"\"m7g\\\" \n\t\u00e9\U0001F600 $${'${x}'} %%{y} 5$ 100%"`)).toMatchObject({
      kind: 'string',
      value: '"m7g\\" \n\té😀 ${x} %{y} 5$ 100%',
      references: [],
    });
  });

  it('normalises strings the way Terraform does, so they compare equal to state', () => {
    expect(value('"cafe\u0301"')).toMatchObject({ kind: 'string', value: 'caf\u00e9' });
  });

  it.each([
    ['5', { kind: 'number', value: 5 }],
    ['1.5e3', { kind: 'number', value: 1500 }],
    ['true', { kind: 'bool', value: true }],
    ['null', { kind: 'null' }],
    ['var.x', { kind: 'reference', reference: { path: ['var', 'x'], complete: true } }],
    ['module.api.type', { kind: 'reference', reference: { path: ['module', 'api', 'type'], complete: true } }],
    ['var.sizes["big"].type', { kind: 'reference', reference: { path: ['var', 'sizes'], complete: false } }],
    ['aws_instance.a.*.id', { kind: 'reference', reference: { path: ['aws_instance', 'a'], complete: false } }],
  ])('reads %s', (source, expected) => {
    expect(value(source)).toMatchObject(expected);
  });

  it('keeps every step of a reference', () => {
    expect(value('var.a["b"][each.key].c[*].d.0')).toMatchObject({
      reference: {
        steps: [
          'var',
          'a',
          { kind: 'string', value: 'b' },
          { reference: { path: ['each', 'key'] } },
          'c',
          null,
          'd',
          { kind: 'number', value: 0 },
        ],
      },
    });
  });

  // Anything here that looked like a plain value could be edited or followed as one.
  it.each([
    ['"m7g.${var.x}"', ['var.x']],
    ['"%{ if var.on }m7g%{ else }${local.b}%{ endif }"', ['var.on', 'local.b']],
    ['"${var.x}${var.y}"', ['var.x', 'var.y']],
    ['" ${var.x}"', ['var.x']],
    ['"${var.x} "', ['var.x']],
    ['(var.x).y', ['var.x']],
    ['-(5)', []],
    ['-5', []],
    ['1e999', []],
    ['!var.x', ['var.x']],
    ['var.x + 1', ['var.x']],
    ['var.c ? var.x : "b"', ['var.c', 'var.x']],
    ['lookup(var.m, var.k)', ['var.m', 'var.k']],
    ['f(var.x).y', ['var.x']],
    ['<<E\nm7g\nE', []],
    ['[for s in var.l : s.id if s.on]', ['var.l', 's.id', 's.on']],
    ['{ for k, v in var.m : k => v... }', ['var.m', 'k', 'v']],
  ])('treats %s as opaque but lists what it uses', (source, expected) => {
    const e = value(source);
    expect(e.kind).toBe('opaque');
    expect(paths(e)).toEqual(expected);
  });

  it.each([
    ['(var.x)', 'reference', 'var.x'],
    ['("m7g")', 'string', '"m7g"'],
    ['"${var.x}"', 'reference', 'var.x'],
    ['"${~ 5 ~}"', 'number', '5'],
  ])('looks inside %s', (source, kind, inside) => {
    const e = value(source);
    if (e.kind !== 'wrapped') throw new Error(e.kind);
    expect(e.inner.kind).toBe(kind);
    expect(source.slice(e.inner.range.start - 4, e.inner.range.end - 4)).toBe(inside);
    expect(paths(e)).toEqual(paths(e.inner));
  });

  it('looks inside wrappers one at a time', () => {
    expect(value('("${(var.x)}")')).toMatchObject({
      kind: 'wrapped',
      inner: { kind: 'wrapped', inner: { kind: 'wrapped', inner: { kind: 'reference' } } },
    });
  });

  it('lists an index key after the chain it belongs to', () => {
    const source = 'var.sizes[each.key].type';
    const e = value(source);
    expect(paths(e)).toEqual(['var.sizes…', 'each.key']);
    expect(e.references[0]!.range).toEqual({ start: 4, end: 4 + source.length });
  });

  it('reaches through objects and tuples, with every reference repeated on each ancestor', () => {
    const e = value('{\n  a = [var.x, { "b c" : var.y }]\n  (var.k) = 1, d.e = 2, "${f}" = 3\n  true = 4\n}');
    expect(e.kind === 'object' && e.entries.map((entry) => entry.key)).toEqual(['a', null, null, null, 'true']);
    expect(paths(e)).toEqual(['var.x', 'var.y', 'var.k', 'd.e', 'f']);
    const tuple = e.kind === 'object' ? e.entries[0]!.value : null;
    expect(tuple).toMatchObject({ kind: 'tuple', items: [{ kind: 'reference' }, { kind: 'object' }] });
    expect(paths(tuple!)).toEqual(['var.x', 'var.y']);
  });

  it('does not take a bare object key for a reference', () => {
    expect(paths(value('{ var = 1 }'))).toEqual([]);
  });

  it('ends a heredoc only at its marker alone on a line', () => {
    const text = 'a = <<EOT\nEOT x\n${b}EOT\n  EOT\nc = 1\n';
    const { attributes } = parseHcl('t.tf', text).body;
    expect(attributes.map((a) => a.name)).toEqual(['a', 'c']);
    expect(text.slice(attributes[0]!.range.start, attributes[0]!.range.end)).toBe(text.slice(0, text.indexOf('\nc')));
  });
});

describe('errors', () => {
  it.each([
    ['a = 1\nb = "x\n', 2, 5],
    ['a = 1\r\n  b = ]\r\n', 2, 7],
    ['\uFEFFa = ]', 1, 5],
    ['a = "😀" ]', 1, 10],
    ['a {\n  b = 1\n', 1, 3],
    ['a = [\n  1,\n', 1, 5],
    ['a = "x ${b\n', 1, 8],
    ['a = <<E\nx\nE', 1, 5],
    ['a = <<E\nE\r\r\n', 2, 2],
    ['a = 1 /* x', 1, 7],
    ['a = "\\q"', 1, 6],
    ['a = "ab\\u12"', 1, 8],
    ['a = 1\na = 2\n', 2, 1],
    ['a = "%{ if x }y"', 1, 6],
    ['a = 1.2.3', 1, 5],
    ["a = 'x'", 1, 5],
    ['a = 1 b = 2', 1, 7],
    ['a { b = 1, c = 2 }', 1, 10],
    ['a = ]\nb = "', 1, 5],
  ])('%j fails at %i:%i', (source, line, column) => {
    expect(errorAt(source)).toMatchObject({ line, column });
  });

  it('describes the problem in plain words', () => {
    expect(errorAt('a = \n').message).toBe('dir/t.tf:1:5: expected a value, found the end of the line');
    expect(errorAt('a = ]').message).toBe('dir/t.tf:1:5: expected a value, found "]"');
    expect(errorAt('a = [1').message).toBe('dir/t.tf:1:5: "[" is never closed');
  });
});

// Messages reach the database and the status page, and var files hold passwords.
it.each([
  'password = "a" S3cret',
  'password = "a" "S3cret"',
  'password = "a" 12345678S3cret',
  'password = S3cret"',
  'password = "S3cret',
  'password = "a%{S3cret}"',
  'password = "\\S3cret"',
  'password = <<S3cret x',
  'password = {\n  a = "b" S3cret = 1\n}',
  'S3cret',
  'a "x${S3cret}" {}',
])('does not quote content in the error for %j', (source) => {
  expect(errorAt(source).message).not.toMatch(/S3cret|12345678/);
});

describe('hostile input', () => {
  const many = 200_000;
  it.each([
    ['parentheses', `a = ${'('.repeat(many)}`],
    ['tuples', `a = ${'['.repeat(many)}`],
    ['objects', `a = ${'{a='.repeat(many)}`],
    ['templates', `a = ${'"${'.repeat(many)}`],
    ['indexes', `a = ${'b['.repeat(many)}`],
    ['calls', `a = ${'f('.repeat(many)}`],
    ['conditionals', `a = ${'b ? '.repeat(many)}`],
    ['for-expressions', `a = ${'[for x in '.repeat(many)}`],
    ['blocks', 'a {\n'.repeat(many)],
  ])('refuses endlessly nested %s', (_name, source) => {
    expect(errorAt(source).message).toContain('levels deep');
  });

  it('allows deeper nesting than real files have', () => {
    expect(value(`${'['.repeat(90)}${']'.repeat(90)}`).kind).toBe('tuple');
  });

  it.each([
    ['signs', `a = ${'-'.repeat(many)}1`],
    ['operators', `a = 1${' + 1'.repeat(many)}`],
    ['conditional ladder', `a = ${'b ? 1 : '.repeat(many)}2`],
    ['steps', `a = b${'.c'.repeat(many)}`],
    ['items', `a = [${'b,'.repeat(many)}]`],
    ['digits', `a = 1${'0'.repeat(many)}`],
    ['line breaks in brackets', `a = [${'\n'.repeat(many)}1${'\n'.repeat(many)}]`],
    ['heredoc lines', `a = <<E\n${'x\n'.repeat(many)}E\n`],
    ['dollar signs', `a = "${'$'.repeat(many)}"`],
    ['escapes', `a = "${'\\\\'.repeat(many)}"`],
    ['directives', `a = "${'%{if b}'.repeat(many)}${'%{endif}'.repeat(many)}"`],
    ['comments', '/**/'.repeat(many)],
  ])('reads long runs of %s in linear time', (_name, source) => {
    const start = performance.now();
    parseHcl('t.tf', source);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  it('reports a heredoc that never ends without rescanning it for every line', () => {
    const start = performance.now();
    expect(errorAt(`a = <<E\n${'x\n'.repeat(many)}`)).toMatchObject({ line: 1, column: 5 });
    expect(performance.now() - start).toBeLessThan(3000);
  });
});
