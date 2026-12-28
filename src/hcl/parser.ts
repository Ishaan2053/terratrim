import type { Attribute, Block, Body, Expression, Reference } from './ast.js';
import { HclSyntaxError } from './ast.js';
import { BOM, type Token, type TokenType, tokenize } from './lexer.js';

/** Far beyond real configurations, and shallow enough that hostile input cannot exhaust the call stack. */
const MAX_DEPTH = 100;

const BINARY = new Set<TokenType>(['||', '&&', '==', '!=', '>', '>=', '<', '<=', '+', '-', '*', '/', '%']);

const CONTENT: Partial<Record<TokenType, string>> = {
  ident: 'a name',
  number: 'a number',
  text: 'text',
  'quote-open': 'a string',
  'quote-close': 'the end of the string',
  'heredoc-open': 'a heredoc',
  'heredoc-close': 'the end of the heredoc',
};

type ExpressionNode = Expression extends infer E
  ? E extends unknown
    ? Omit<E, 'range' | 'references'>
    : never
  : never;

export class Parser {
  private readonly tokens: Token[];
  private next = 0;
  /** End of the last token read. */
  private last = 0;
  private depth = 0;
  /** Line breaks end things in bodies and objects, and mean nothing inside other brackets. */
  private newlines = true;
  /** Every reference so far in source order, so the ones inside an expression are always a contiguous slice. */
  private readonly references: Reference[] = [];

  constructor(
    private readonly path: string,
    private readonly text: string,
  ) {
    this.tokens = tokenize(text);
  }

  file(): Body {
    const start = this.text.startsWith(BOM) ? 1 : 0;
    const body = this.bodyItems(start, 'eof', null);
    return { ...body, range: { start, end: this.text.length } };
  }

  // -------------------------------------------------------------- structure

  /** Reads items up to and including `close`. The range is everything between the delimiters. */
  private bodyItems(start: number, close: 'eof' | '}', open: Token | null): Body {
    const attributes: Attribute[] = [];
    const blocks: Block[] = [];
    const names = new Set<string>();
    for (;;) {
      const token = this.read();
      if (token.type === close) return { range: { start, end: token.start }, attributes, blocks };
      if (token.type === 'newline') continue;
      if (token.type !== 'ident') this.unexpected(token, 'an argument or block', open);

      if (this.peek().type === '=') {
        const attribute = this.attribute(token);
        if (names.has(attribute.name)) this.fail(token.start, `"${attribute.name}" is already set in this block`);
        names.add(attribute.name);
        attributes.push(attribute);
      } else {
        blocks.push(this.block(token));
      }
      const end = this.peek();
      if (end.type !== 'eof') this.expect('newline', 'a new line');
    }
  }

  private attribute(name: Token): Attribute {
    this.expect('=', '"="');
    const value = this.expression();
    return {
      name: this.slice(name),
      nameRange: { start: name.start, end: name.end },
      range: { start: name.start, end: value.range.end },
      value,
    };
  }

  private block(type: Token): Block {
    const labels: string[] = [];
    for (;;) {
      const token = this.read();
      if (token.type === '{') {
        this.enter(token);
        const body = this.blockBody(token);
        this.depth--;
        return { type: this.slice(type), labels, range: { start: type.start, end: this.last }, body };
      }
      if (token.type === 'ident') labels.push(this.slice(token));
      else if (token.type === 'quote-open') labels.push(this.label(token));
      else this.unexpected(token, 'a block label, "{" or "="');
    }
  }

  private blockBody(open: Token): Body {
    const first = this.peek();
    if (first.type !== 'ident') return this.bodyItems(open.end, '}', open);

    // `name { argument = value }`: exactly one argument, and all on one line.
    this.read();
    if (this.peek().type !== '=') this.unexpected(this.peek(), '"=" (a one-line block can only hold one argument)');
    const attribute = this.attribute(first);
    const close = this.expect('}', '"}"', open);
    return { range: { start: open.end, end: close.start }, attributes: [attribute], blocks: [] };
  }

  private label(open: Token): string {
    let label = '';
    for (;;) {
      const token = this.read();
      if (token.type === 'quote-close') return label;
      if (token.type !== 'text') this.unexpected(token, 'plain text (block labels cannot hold templates)', open);
      label += this.unescape(token);
    }
  }

  // ------------------------------------------------------------ expressions

  private expression(): Expression {
    const from = this.references.length;
    const first = this.peek();
    this.enter(first);
    let value = this.operation();
    const conditional = this.peek().type === '?';
    // The false branch is a loop, not recursion: long `a ? b : c ? d : ...` ladders are legitimate.
    while (this.accept('?')) {
      this.expression();
      this.expect(':', '":" and the value for when the condition is false');
      this.operation();
    }
    if (conditional) value = this.node({ kind: 'opaque' }, first.start, from);
    this.depth--;
    return value;
  }

  /** Operators all end up opaque, so precedence does not matter: only what is accepted and where it ends. */
  private operation(): Expression {
    const from = this.references.length;
    const { start } = this.peek();
    const value = this.operand();
    if (!BINARY.has(this.peek().type)) return value;
    while (BINARY.has(this.peek().type)) {
      this.read();
      this.operand();
    }
    return this.node({ kind: 'opaque' }, start, from);
  }

  private operand(): Expression {
    const from = this.references.length;
    const { start } = this.peek();
    let negated = false;
    while (this.accept('-') || this.accept('!')) negated = true;
    const value = this.steps(this.term());
    return negated ? this.node({ kind: 'opaque' }, start, from) : value;
  }

  /** `.name`, `.0`, `.*`, `[*]` and `[key]` after a term. */
  private steps(term: Expression): Expression {
    const from = this.references.length - term.references.length;
    const reference = term.kind === 'reference' ? term.reference : null;
    let complete = true;
    let attributeSplat = false;
    let stepped = false;
    for (; ; stepped = true) {
      if (this.accept('.')) {
        const step = this.read();
        if (step.type === 'ident') {
          if (complete) reference?.path.push(this.slice(step));
          reference?.steps.push(this.slice(step));
          continue;
        }
        complete = false;
        if (step.type === 'number') {
          if (this.slice(step).includes('.')) this.fail(step.start, 'chained indexes must be written like [0][1]');
          const value = this.number(step);
          reference?.steps.push(this.node({ kind: 'number', value }, step.start, this.references.length));
        } else if (step.type === '*' && !attributeSplat) {
          attributeSplat = true;
          reference?.steps.push(null);
        } else {
          this.unexpected(step, 'an attribute name');
        }
      } else if (this.peek().type === '[') {
        const open = this.read();
        complete = false;
        attributeSplat = false;
        if (this.accept('*')) {
          this.expect(']', '"]"', open);
          reference?.steps.push(null);
        } else {
          this.withNewlines(false, () => {
            const index = this.expression();
            reference?.steps.push(index);
            this.expect(']', '"]"', open);
          });
        }
      } else {
        break;
      }
    }
    if (!stepped) return term;
    if (!reference) return this.node({ kind: 'opaque' }, term.range.start, from);
    reference.complete = complete;
    reference.range.end = this.last;
    return this.node({ kind: 'reference', reference }, term.range.start, from);
  }

  private term(): Expression {
    const from = this.references.length;
    const token = this.read();
    const node = (value: ExpressionNode) => this.node(value, token.start, from);
    switch (token.type) {
      case 'number': {
        const value = this.number(token);
        // Legal HCL, but no JavaScript number can stand for it.
        return node(Number.isFinite(value) ? { kind: 'number', value } : { kind: 'opaque' });
      }
      case 'ident':
        return this.word(token);
      case 'quote-open': {
        const value = this.template(token, 'quote-close');
        if (value === null) return node({ kind: 'opaque' });
        return node(typeof value === 'string' ? { kind: 'string', value } : { kind: 'wrapped', inner: value });
      }
      case 'heredoc-open':
        this.template(token, 'heredoc-close');
        return node({ kind: 'opaque' });
      case '(':
        return node(
          this.withNewlines(false, () => {
            const inner = this.expression();
            this.expect(')', '")"', token);
            return { kind: 'wrapped', inner };
          }),
        );
      case '[':
        return node(this.withNewlines(false, () => this.tuple(token)));
      case '{':
        // `for` may come after line breaks, which otherwise count inside braces.
        if (this.withNewlines(false, () => this.atKeyword('for'))) {
          return node(this.withNewlines(false, () => this.forExpression(token, '}')));
        }
        return node(this.withNewlines(true, () => this.object(token)));
      default:
        return this.unexpected(token, 'a value');
    }
  }

  private word(token: Token): Expression {
    const from = this.references.length;
    const next = this.peek().type;
    if (next === '(' || next === '::') {
      let name = this.slice(token);
      while (this.accept('::')) name += `::${this.slice(this.expect('ident', 'a function name'))}`;
      const args = this.args(this.expect('(', '"("'));
      return this.node({ kind: 'opaque', call: { name, args } }, token.start, from);
    }
    const name = this.slice(token);
    if (name === 'true' || name === 'false') {
      return this.node({ kind: 'bool', value: name === 'true' }, token.start, from);
    }
    if (name === 'null') return this.node({ kind: 'null' }, token.start, from);
    const reference: Reference = {
      path: [name],
      complete: true,
      steps: [name],
      range: { start: token.start, end: token.end },
    };
    this.references.push(reference);
    return this.node({ kind: 'reference', reference }, token.start, from);
  }

  private args(open: Token): Expression[] {
    return this.withNewlines(false, () => {
      const args: Expression[] = [];
      while (!this.accept(')')) {
        this.notAtEnd(open);
        args.push(this.expression());
        if (this.accept('...') || this.peek().type !== ',') {
          this.expect(')', '"," or ")"', open);
          break;
        }
        this.read();
      }
      return args;
    });
  }

  private tuple(open: Token): ExpressionNode {
    if (this.atKeyword('for')) return this.forExpression(open, ']');
    const items: Expression[] = [];
    while (!this.accept(']')) {
      this.notAtEnd(open);
      items.push(this.expression());
      if (this.accept(',')) continue;
      this.expect(']', '"," or "]"', open);
      break;
    }
    return { kind: 'tuple', items };
  }

  private object(open: Token): ExpressionNode {
    const entries: { key: string | null; value: Expression }[] = [];
    for (;;) {
      if (this.accept('newline')) continue;
      if (this.accept('}')) break;
      this.notAtEnd(open);
      const key = this.objectKey();
      if (!this.accept('=')) this.expect(':', '"=" or ":"', open);
      entries.push({ key, value: this.expression() });
      if (this.accept(',') || this.accept('newline')) continue;
      this.expect('}', 'a new line, "," or "}"', open);
      break;
    }
    return { kind: 'object', entries };
  }

  private objectKey(): string | null {
    const from = this.references.length;
    const key = this.expression();
    switch (key.kind) {
      case 'string':
        return key.value;
      case 'bool':
      case 'null':
        return this.text.slice(key.range.start, key.range.end);
      case 'reference': {
        if (!key.reference.complete || key.reference.path.length > 1) return null;
        // A bare word here is a name, not a reference. `(word)` would be one, and is wrapped.
        this.references.length = from;
        return key.reference.path[0]!;
      }
      default:
        return null;
    }
  }

  private forExpression(open: Token, close: '}' | ']'): ExpressionNode {
    this.read();
    this.forHeader();
    this.expect(':', '":"', open);
    this.expression();
    if (close === '}') {
      this.expect('=>', '"=>" and a value (this builds an object)', open);
      this.expression();
      this.accept('...');
    }
    if (this.atKeyword('if')) {
      this.read();
      this.expression();
    }
    this.expect(close, `"${close}"`, open);
    return { kind: 'opaque' };
  }

  /** `k, v in collection`, after the `for`. */
  private forHeader(): void {
    this.expect('ident', 'a variable name');
    if (this.accept(',')) this.expect('ident', 'a variable name');
    if (!this.atKeyword('in')) this.unexpected(this.peek(), '"in"');
    this.read();
    this.expression();
  }

  // -------------------------------------------------------------- templates

  /** Reads to the closing delimiter. Returns the text, the expression if one is all there is, or null for any mixture. */
  private template(open: Token, close: 'quote-close' | 'heredoc-close'): string | Expression | null {
    const directives: { keyword: 'if' | 'for' | 'else'; token: Token }[] = [];
    let literal = '';
    let plain = true;
    let only: Expression | null = null;
    for (let parts = 1; ; parts++) {
      const token = this.read();
      if (token.type === close) break;
      if (token.type === 'text') {
        only = null;
        if (close === 'quote-close') literal += this.unescape(token);
        continue;
      }
      plain = false;
      if (token.type !== 'interpolation' && token.type !== 'directive') this.unexpected(token, 'text', open);
      const inner = this.withNewlines(false, () => {
        const value = token.type === 'interpolation' ? this.expression() : this.directive(token, directives);
        this.expect('template-end', '"}"', token);
        return value;
      });
      only = parts === 1 ? inner : null;
    }
    const unclosed = directives.at(-1);
    if (unclosed) this.fail(unclosed.token.start, `this template "${unclosed.keyword}" is not closed`);
    // Terraform normalises every string this way, so state holds the same form.
    return plain ? literal.normalize('NFC') : only;
  }

  private directive(open: Token, stack: { keyword: 'if' | 'for' | 'else'; token: Token }[]): null {
    const token = this.expect('ident', 'a template directive', open);
    const keyword = this.slice(token);
    const current = stack.at(-1)?.keyword;
    if (keyword === 'if') {
      this.expression();
      stack.push({ keyword, token: open });
    } else if (keyword === 'for') {
      this.forHeader();
      stack.push({ keyword, token: open });
    } else if (keyword === 'else' && current === 'if') {
      stack[stack.length - 1] = { keyword, token: open };
    } else if (
      (keyword === 'endif' && (current === 'if' || current === 'else')) ||
      (keyword === 'endfor' && current === 'for')
    ) {
      stack.pop();
    } else {
      this.fail(token.start, 'unexpected template directive');
    }
    return null;
  }

  private unescape(token: Token): string {
    const { text } = this;
    let out = '';
    let copied = token.start;
    let i = token.start;
    while (i < token.end) {
      const char = text[i]!;
      let value: string;
      let length = 2;
      if (char === '\\') {
        const code = text[i + 1]!;
        const simple = ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' } as Record<string, string>)[code];
        if (simple !== undefined) {
          value = simple;
        } else if (code === 'u' || code === 'U') {
          const digits = code === 'u' ? 4 : 8;
          const hex = text.slice(i + 2, Math.min(i + 2 + digits, token.end));
          const point = /^[0-9a-fA-F]+$/.test(hex) && hex.length === digits ? Number.parseInt(hex, 16) : -1;
          if (point < 0) this.fail(i, `"\\${code}" must be followed by ${digits} hexadecimal digits`);
          if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) this.fail(i, 'not a Unicode character');
          value = String.fromCodePoint(point);
          length += digits;
        } else {
          this.fail(i, 'unknown escape sequence');
        }
      } else if ((char === '$' || char === '%') && text[i + 1] === char && text[i + 2] === '{') {
        value = `${char}{`;
        length = 3;
      } else {
        i++;
        continue;
      }
      out += text.slice(copied, i) + value;
      i += length;
      copied = i;
    }
    return out + text.slice(copied, token.end);
  }

  // ---------------------------------------------------------------- helpers

  private node(value: ExpressionNode, start: number, firstReference: number): Expression {
    return { ...value, range: { start, end: this.last }, references: this.references.slice(firstReference) };
  }

  private number(token: Token): number {
    const value = Number(this.slice(token));
    if (Number.isNaN(value)) this.fail(token.start, 'not a number');
    return value;
  }

  private slice(token: Token): string {
    return this.text.slice(token.start, token.end);
  }

  private peek(): Token {
    let i = this.next;
    if (!this.newlines) while (this.tokens[i]!.type === 'newline') i++;
    return this.tokens[i]!;
  }

  private read(): Token {
    if (!this.newlines) while (this.tokens[this.next]!.type === 'newline') this.next++;
    const token = this.tokens[this.next]!;
    // The last token (eof or invalid) can be read any number of times.
    if (this.next < this.tokens.length - 1) this.next++;
    this.last = token.end;
    return token;
  }

  private accept(type: TokenType): boolean {
    if (this.peek().type !== type) return false;
    this.read();
    return true;
  }

  private expect(type: TokenType, wanted: string, open: Token | null = null): Token {
    const token = this.read();
    return token.type === type ? token : this.unexpected(token, wanted, open);
  }

  /** Blames the open bracket rather than the end of the file. */
  private notAtEnd(open: Token): void {
    if (this.peek().type === 'eof') this.unexpected(this.peek(), 'a value', open);
  }

  private atKeyword(word: string): boolean {
    const token = this.peek();
    return token.type === 'ident' && this.slice(token) === word;
  }

  private withNewlines<T>(newlines: boolean, parse: () => T): T {
    const before = this.newlines;
    this.newlines = newlines;
    const result = parse();
    this.newlines = before;
    return result;
  }

  private enter(token: Token): void {
    if (++this.depth > MAX_DEPTH) this.fail(token.start, `nested more than ${MAX_DEPTH} levels deep`);
  }

  /** `open` is the bracket being closed: at the end of the file, that is the useful place to point at. */
  private unexpected(token: Token, wanted: string, open: Token | null = null): never {
    if (token.type === 'invalid') this.fail(token.start, token.message!);
    if (token.type === 'eof' && open) this.fail(open.start, `"${this.slice(open).trim()}" is never closed`);
    this.fail(token.start, `expected ${wanted}, found ${this.describe(token)}`);
  }

  /** Messages end up in logs and on the status page, and a var file may hold passwords, so content is never quoted. */
  private describe(token: Token): string {
    if (token.type === 'eof') return 'the end of the file';
    if (token.type === 'newline') return 'the end of the line';
    return CONTENT[token.type] ?? `"${this.slice(token)}"`;
  }

  private fail(offset: number, message: string): never {
    const before = this.text.slice(this.text.startsWith(BOM) ? 1 : 0, offset);
    const lineStart = before.lastIndexOf('\n') + 1;
    throw new HclSyntaxError(this.path, before.split('\n').length, before.length - lineStart + 1, message);
  }
}
