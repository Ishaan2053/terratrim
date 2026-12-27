// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import * as fc from 'fast-check';

/**
 * Random HCL source, meant to be mostly valid: a rejected program compares nothing but the rejection, so invalid pieces
 * are kept rare here. `damaged` is where broken input comes from.
 */

const rarely = (common: fc.Arbitrary<string>, rare: fc.Arbitrary<string>) =>
  fc.oneof({ weight: 60, arbitrary: common }, { weight: 1, arbitrary: rare });

const word = rarely(
  fc.constantFrom('a', 'b1', 'var', 'local', 'each', 'été', 'with-dash', '_x', 'true', 'false', 'null'),
  fc.constantFrom('for', 'in', 'if'),
);
const name = fc.constantFrom(
  ...['a', 'b', 'c-d', '_e', 'size', 'été', 'for', 'null', 'tags', 'type', 'ami', 'count', 'x1', 'x2', 'x3', 'x4'],
);
const number = rarely(
  fc.constantFrom('0', '5', '12.50', '1e3', '2.5E-2', '007', '123456789012345678901', '1e400', '1.e5'),
  fc.constantFrom('1.2.3', '1e2.5'),
);
/** Between tokens where a line break would end the item. */
const gap = fc.constantFrom('', '', ' ', ' ', '\t', '/* c */', ' /* }\n" */ ');
/** Between tokens inside brackets. */
const wide = fc.constantFrom('', ' ', ' ', '\n', '\r\n', ' # it"s {\n', '// c\r\n', '/**/');
const characters = rarely(
  fc.constantFrom(
    ...['a', ' ', '}', '{', '$ ', '$$ ', '% ', '%% ', '$${', '%%{', '$$${', '$}', '%}', "'", '#', '//', '~ ', '<<E'],
    ...['é', 'e\u0301', '😀', '€'],
  ),
  // These turn a `${` that follows into an escape, which usually unbalances the rest.
  fc.constantFrom('$', '%', '$$', '%%'),
);
const quotedCharacters = rarely(
  fc.oneof(characters, fc.constantFrom('\\n', '\\"', '\\\\', '\\t', '\\r', '\\u00e9', '\\U0001F600')),
  fc.constantFrom('\\q', '\\u00', '\\uD800', '\\U00110000'),
);

const join = (...parts: fc.Arbitrary<string>[]) => fc.tuple(...parts).map((p) => p.join(''));
const repeat = (part: fc.Arbitrary<string>, maxLength = 4) => fc.array(part, { maxLength }).map((p) => p.join(''));
const separated = (part: fc.Arbitrary<string>, separator: fc.Arbitrary<string>, maxLength = 3) =>
  fc.array(fc.tuple(part, separator), { maxLength }).map((p) => p.flat().join(''));
const text = (s: string) => fc.constant(s);
const nested = { depthSize: 'small', withCrossShrink: true } as const;

const { expression } = fc.letrec<{ expression: string; term: string; template: string; heredoc: string }>((tie) => {
  const inner = tie('expression');
  const tilde = fc.constantFrom('', '', '~');
  const sequence = (sigil: string, content: fc.Arbitrary<string>) =>
    join(text(`${sigil}{`), tilde, wide, content, wide, tilde, text('}'));
  const step = fc.oneof(
    { weight: 3, arbitrary: join(text('.'), word) },
    fc.constantFrom('.0', '[*]', '["k"]', '[0]'),
    join(text('['), wide, inner, wide, text(']')),
  );
  const steps = join(repeat(step, 3), fc.constantFrom('', '', '', '.*', '.*.b', '.*.b.0.c[1]'));
  const loop = join(text('for '), word, fc.constantFrom('', ', v'), text(' in '), inner, wide, text(':'), wide, inner);
  const condition = fc.oneof(text(''), join(text(' if '), inner));
  const pair = join(fc.oneof(word, word, tie('term')), gap, fc.constantFrom('=', ':'), gap, inner);
  return {
    template: repeat(
      fc.oneof(
        { weight: 4, arbitrary: characters },
        { weight: 1, arbitrary: sequence('$', inner) },
        {
          weight: 1,
          arbitrary: join(
            sequence('%', join(text('if '), inner)),
            characters,
            fc.constantFrom('', '%{ else }', '%{~else~}é'),
            sequence('%', text('endif')),
          ),
        },
        {
          weight: 1,
          arbitrary: join(sequence('%', join(text('for x in '), inner)), characters, sequence('%', text('endfor'))),
        },
      ),
    ),
    heredoc: join(
      fc.constantFrom('<<E', '<<-E'),
      fc.constantFrom('\n', '\r\n'),
      repeat(join(fc.constantFrom('', '  ', 'E', '\t'), tie('template'), fc.constantFrom('\n', '\r\n')), 3),
      fc.constantFrom('E\n', '  E\n', 'E \r\n'),
    ),
    term: fc.oneof(
      nested,
      word,
      number,
      repeat(quotedCharacters).map((s) => `"${s}"`),
      join(text('"'), tie('template'), text('"')),
      join(text('('), wide, inner, wide, text(')')),
      join(text('['), wide, separated(inner, join(wide, text(','), wide)), text(']')),
      join(text('{'), wide, separated(pair, fc.constantFrom('\n', ',', ', \n', ' # c\r\n')), text('}')),
      join(text('['), wide, loop, condition, wide, text(']')),
      join(text('{'), wide, loop, text(' => '), inner, fc.constantFrom('', '...'), condition, wide, text('}')),
      join(fc.constantFrom('max', 'ns::f', 'p::q::r'), gap, text('('), separated(inner, text(', ')), text(')')),
      // The closing marker needs its line break, which only brackets can absorb.
      join(text('['), tie('heredoc'), text(']')),
    ),
    expression: fc.oneof(
      nested,
      { weight: 4, arbitrary: tie('term') },
      { weight: 3, arbitrary: join(word, steps) },
      { weight: 1, arbitrary: join(tie('term'), text(' '), steps) },
      { weight: 1, arbitrary: join(fc.constantFrom('-', '!', '- '), tie('term')) },
      {
        weight: 1,
        arbitrary: join(
          inner,
          gap,
          fc.constantFrom('+', '-', '*', '/ ', '%', '==', '!=', '<', '<=', '>', '>=', '&&', '||'),
          gap,
          inner,
        ),
      },
      { weight: 1, arbitrary: join(inner, gap, text('?'), gap, inner, text(' : '), inner) },
    ),
  };
});

const attribute = join(name, gap, text('='), gap, expression);
const label = fc.oneof(
  name,
  repeat(quotedCharacters, 3).map((s) => `"${s}"`),
);
const lineEnd = fc.constantFrom('\n', '\n', '\r\n', ' # c\n', '\n\n');

const { body } = fc.letrec<{ body: string; block: string }>((tie) => ({
  block: join(
    name,
    repeat(join(text(' '), label), 2),
    gap,
    text('{'),
    fc.oneof(nested, join(gap, attribute, gap), join(lineEnd, tie('body'))),
    text('}'),
  ),
  body: repeat(join(fc.oneof({ depthSize: 'small' }, attribute, tie('block')), lineEnd), 4),
}));

export const program = join(fc.constantFrom('', '', '\uFEFF'), body);

/** A program with a few characters removed, or swapped for something disruptive. */
export const damaged = fc
  .tuple(
    program,
    fc.array(
      fc.tuple(
        fc.nat(),
        fc.nat({ max: 2 }),
        fc.constantFrom(
          ...['', '"', '{', '}', '(', ')', '[', ']', '\n', '\r', ',', '=', '.', '*', '$', '${', '%{', '~}', '\\', '/*'],
          ...['<<E\n', 'E', '0', ' ', ';', "'", '&', '😀', '\u00a0', '-', ':', '::', '...', '?', '%{else}', '%{endif}'],
          ...['\0', '\uFEFF', '\u0085', 'a', ' in ', '=>', '#', '\t'],
        ),
      ),
      { minLength: 1, maxLength: 3 },
    ),
  )
  .map(([source, edits]) => {
    let points = [...source];
    for (const [at, remove, insert] of edits) {
      const i = at % (points.length + 1);
      points = [...points.slice(0, i), insert, ...points.slice(i + remove)];
    }
    return points.join('');
  });
