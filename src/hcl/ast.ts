/** Syntax tree for the subset of HCL native syntax we need. Every node carries exact source offsets. */

/** UTF-16 string offsets, `[start, end)`. */
export interface Range {
  start: number;
  end: number;
}

export interface HclFile {
  path: string;
  text: string;
  body: Body;
}

export interface Body {
  range: Range;
  attributes: Attribute[];
  blocks: Block[];
}

export interface Block {
  type: string;
  labels: string[];
  range: Range;
  body: Body;
}

export interface Attribute {
  name: string;
  nameRange: Range;
  range: Range;
  value: Expression;
}

/** A dotted/indexed path: `var.x`, `module.a.b`, `each.value`. */
export interface Reference {
  /** Leading static segments, e.g. `['var', 'sizes']` for `var.sizes[each.key].type`. */
  path: string[];
  /** True when the whole path is static names, i.e. there were no index or splat steps. */
  complete: boolean;
  /** All of it: names, the expressions between `[` and `]`, and null for a splat. `.0` is the same as `[0]`. */
  steps: (string | Expression | null)[];
  range: Range;
}

/**
 * `string`/`number`/`bool`/`null` are bare literals (a string has no interpolation; `value` is unescaped).
 * `reference` is an expression that is nothing but one reference.
 * `object`/`tuple` keep children so values can be reached through them.
 * `wrapped` is `(inner)` or `"${inner}"`, which are worth exactly what is inside, whatever its type.
 * Everything else (other templates, calls, conditionals, operators, for-expressions, heredocs) is `opaque`.
 * `call` is there if all of it is one function call, with the arguments as written.
 * `references` lists every reference anywhere inside, including inside templates and nested children.
 */
export type Expression = { range: Range; references: Reference[] } & (
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'reference'; reference: Reference }
  | { kind: 'object'; entries: { key: string | null; value: Expression }[] }
  | { kind: 'tuple'; items: Expression[] }
  | { kind: 'wrapped'; inner: Expression }
  | { kind: 'opaque'; call?: { name: string; args: Expression[] } }
);

export class HclSyntaxError extends Error {
  constructor(
    readonly file: string,
    readonly line: number,
    readonly column: number,
    message: string,
  ) {
    super(`${file}:${line}:${column}: ${message}`);
    this.name = 'HclSyntaxError';
  }
}
