import { type TokenType, tokenize } from '../hcl/lexer.js';

/** What an expression may hold. Both are possible if the resource does not say how many instances it has. */
interface Held {
  /** One instance of the resource. */
  instance: boolean;
  /** Several of them, as a list or by key. */
  collection: boolean;
}

/** How the expression around a resource uses it. `loop` leaves it to every use of the variable. */
export type Selection = { kind: 'nothing' } | { kind: 'attribute' | 'loop'; name: string };

/** The result still holds whole instances. */
const COLLECTING = new Set(['values', 'concat', 'merge', 'tolist']);
/** The result is one instance from the first argument. */
const PICKING = new Set(['one', 'element', 'lookup']);
const COUNTING = new Set(['length', 'keys']);

const OPENING = new Set<TokenType | undefined>([
  '(',
  '[',
  '{',
  'interpolation',
  'directive',
  'quote-open',
  'heredoc-open',
]);
const CLOSING = new Set<TokenType | undefined>([')', ']', '}', 'template-end', 'quote-close', 'heredoc-close']);
const COMPARING = new Set<TokenType | undefined>(['==', '!=']);
/** What can stand before `x == null` so that the comparison takes all of `x` and nothing else. */
const BEFORE_COMPARISON = new Set<TokenType | undefined>([
  '(',
  '[',
  ',',
  '=',
  ':',
  '=>',
  '?',
  '&&',
  '||',
  'interpolation',
]);

/**
 * Looks at the code around a whole object, from the inside out, for the point where only part of it is used. `start`
 * and `end` are the place of the object in `text`, which is one expression. Null if the object may be used as a whole.
 */
export function selectionFrom(text: string, start: number, end: number, held: Held): Selection | null {
  // A heredoc only ends at a line break, which is not part of the expression.
  const tokens = tokenize(`${text}\n`).filter(({ type }) => type !== 'newline' && type !== 'eof');
  const type = (index: number) => tokens[index]?.type;
  const word = (index: number) => {
    const token = tokens[index];
    return token?.type === 'ident' ? text.slice(token.start, token.end) : null;
  };

  let first = tokens.findIndex((token) => token.start === start);
  let next = tokens.findIndex((token) => token.start >= end);
  if (first < 0) return null;
  if (next < 0) next = tokens.length;
  let { instance, collection } = held;

  for (;;) {
    if (comparedWithNull(first, next)) return { kind: 'nothing' };
    if (word(first - 1) === 'in') {
      const ends = type(next) === ':' || type(next) === 'template-end';
      const variable = word(first - 2);
      return collection && ends && variable !== null ? { kind: 'loop', name: variable } : null;
    }

    const open = enclosing(first);
    const close = open < 0 ? -1 : closing(open);
    // The object must be an item of its own, not part of a larger one.
    if (close < 0 || !(first - 1 === open || type(first - 1) === ',')) return null;
    if (!(next === close || type(next) === ',')) return null;

    if (type(open) === '[' && startsTuple(open)) {
      // In a list of lists the loop variable would be a list, and its attributes would be instances.
      if (!instance) return null;
      first = open;
    } else if (type(open) === '(' && type(open - 2) !== '::') {
      const name = word(open - 1) ?? '';
      if (COUNTING.has(name)) return { kind: 'nothing' };
      if (PICKING.has(name)) return collection && first - 1 === open ? attributeAt(close + 1) : null;
      if (!COLLECTING.has(name) || !collection) return null;
      first = open - 1;
    } else return null;
    next = close + 1;
    instance = false;
    collection = true;

    // `x[0].id`, `x[*].id` and `x.*.id`
    if (type(next) === '[') return attributeAt(closing(next) + 1);
    if (type(next) === '.' && type(next + 1) === '*') return attributeAt(next + 2);
    if (type(next) === '.') return null;
  }

  function attributeAt(index: number): Selection | null {
    const name = type(index) === '.' ? word(index + 1) : null;
    return name === null ? null : { kind: 'attribute', name };
  }

  function comparedWithNull(from: number, to: number): boolean {
    if (COMPARING.has(type(to)) && word(to + 1) === 'null') {
      const before = type(from - 1);
      return before === undefined || BEFORE_COMPARISON.has(before) || word(from - 1) === 'if';
    }
    return COMPARING.has(type(from - 1)) && word(from - 2) === 'null';
  }

  /** A `[` after a value is an index instead. */
  function startsTuple(open: number): boolean {
    const before = type(open - 1);
    return before === undefined || word(open - 1) === 'in' || before === '(' || before === ',' || before === '=';
  }

  function enclosing(index: number): number {
    let depth = 0;
    for (let i = index - 1; i >= 0; i--) {
      if (CLOSING.has(type(i))) depth++;
      else if (OPENING.has(type(i)) && depth-- === 0) return i;
    }
    return -1;
  }

  function closing(open: number): number {
    let depth = 0;
    for (let i = open; i < tokens.length; i++) {
      if (OPENING.has(type(i))) depth++;
      else if (CLOSING.has(type(i)) && --depth === 0) return i;
    }
    return -1;
  }
}
