/**
 * HCL is not regular: strings hold templates, templates hold expressions, and those hold strings again. The scanner keeps
 * an explicit stack of modes, so nesting costs memory rather than call depth.
 */

export type TokenType =
  | 'ident'
  | 'number'
  /** A line break, or a line comment including its line break. */
  | 'newline'
  | 'quote-open'
  | 'quote-close'
  | 'heredoc-open'
  | 'heredoc-close'
  /** Raw text inside a string or heredoc, escapes not yet resolved. */
  | 'text'
  /** `${` */
  | 'interpolation'
  /** `%{` */
  | 'directive'
  | 'template-end'
  | 'eof'
  /** Always the last token. Kept in the stream so an earlier syntax error is still reported first. */
  | 'invalid'
  | SymbolToken;

const SYMBOLS = [
  ...['...', '==', '!=', '>=', '<=', '&&', '||', '::', '=>'],
  ...['{', '}', '[', ']', '(', ')', '.', ',', '*', '/', '%', '+', '-', '=', '<', '>', '!', '?', ':'],
] as const;
type SymbolToken = (typeof SYMBOLS)[number];

export interface Token {
  type: TokenType;
  start: number;
  end: number;
  /** Only on `invalid`. */
  message?: string;
}

type Mode =
  | { kind: 'code' /** Unclosed `{` since this mode began. */; braces: number; template: boolean }
  | { kind: 'string'; open: number }
  | { kind: 'heredoc'; open: number; marker: string; lineStart: boolean };

const IDENT = /[\p{ID_Start}_][\p{ID_Continue}-]*/uy;
const HEREDOC = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;

export const BOM = '\uFEFF';

export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const modes: Mode[] = [{ kind: 'code', braces: 0, template: false }];
  let pos = text.startsWith(BOM) ? 1 : 0;

  const emit = (type: TokenType, end: number) => {
    tokens.push({ type, start: pos, end });
    pos = end;
  };
  const invalid = (start: number, message: string) => {
    tokens.push({ type: 'invalid', start, end: Math.min(start + 1, text.length), message });
    return tokens;
  };

  for (;;) {
    const mode = modes.at(-1)!;

    if (mode.kind !== 'code') {
      const quoted = mode.kind === 'string';
      if (mode.kind === 'heredoc' && mode.lineStart) {
        const newline = text.indexOf('\n', pos);
        const end = text[newline - 1] === '\r' ? newline - 1 : newline;
        if (newline !== -1 && isMarker(text.slice(pos, end), mode.marker)) {
          // The line break stays outside, because it also ends the attribute.
          emit('heredoc-close', end);
          modes.pop();
          continue;
        }
      }

      const end = textEnd(text, pos, quoted);
      if (end > pos) {
        if (mode.kind === 'heredoc') mode.lineStart = text[end - 1] === '\n';
        emit('text', end);
        continue;
      }
      const char = text[pos];
      if (char === '$' || char === '%') {
        if (mode.kind === 'heredoc') mode.lineStart = false;
        emit(char === '$' ? 'interpolation' : 'directive', text[pos + 2] === '~' ? pos + 3 : pos + 2);
        modes.push({ kind: 'code', braces: 0, template: true });
      } else if (char === '"') {
        emit('quote-close', pos + 1);
        modes.pop();
      } else if (quoted) {
        return invalid(mode.open, 'this string is not closed on the same line');
      } else if (char === '\r') {
        return invalid(pos, 'carriage return without a line feed');
      } else {
        return invalid(mode.open, 'this heredoc has no closing marker on a line of its own');
      }
      continue;
    }

    const char = text[pos];
    if (char === undefined) {
      emit('eof', pos);
      return tokens;
    }
    if (char === ' ' || char === '\t') {
      pos++;
    } else if (char === '\n') {
      emit('newline', pos + 1);
    } else if (char === '\r' && text[pos + 1] === '\n') {
      emit('newline', pos + 2);
    } else if (char === '#' || text.startsWith('//', pos)) {
      const newline = text.indexOf('\n', pos);
      if (newline === -1) pos = text.length;
      else emit('newline', newline + 1);
    } else if (text.startsWith('/*', pos)) {
      const close = text.indexOf('*/', pos + 2);
      if (close === -1) return invalid(pos, 'this comment is not closed');
      pos = close + 2;
    } else if (char === '"') {
      modes.push({ kind: 'string', open: pos });
      emit('quote-open', pos + 1);
    } else if (char === '{') {
      mode.braces++;
      emit('{', pos + 1);
    } else if (char === '}' || text.startsWith('~}', pos)) {
      const end = char === '}' ? pos + 1 : pos + 2;
      if (mode.template && mode.braces === 0) {
        emit('template-end', end);
        modes.pop();
      } else if (char === '~') {
        return invalid(pos, '"~}" can only close a template sequence');
      } else {
        mode.braces--;
        emit('}', end);
      }
    } else if (char >= '0' && char <= '9') {
      emit('number', numberEnd(text, pos));
    } else {
      IDENT.lastIndex = pos;
      if (IDENT.test(text)) {
        emit('ident', IDENT.lastIndex);
        continue;
      }
      HEREDOC.lastIndex = pos;
      const heredoc = char === '<' ? HEREDOC.exec(text) : null;
      if (heredoc) {
        modes.push({ kind: 'heredoc', open: pos, marker: heredoc[1]!, lineStart: true });
        emit('heredoc-open', HEREDOC.lastIndex);
        continue;
      }
      const symbol = SYMBOLS.find((s) => text.startsWith(s, pos));
      if (!symbol) return invalid(pos, `unexpected character ${JSON.stringify(charAt(text, pos))}`);
      emit(symbol, pos + symbol.length);
    }
  }
}

function charAt(text: string, pos: number): string {
  return String.fromCodePoint(text.codePointAt(pos)!);
}

/** HCL lets the closing marker be indented and followed by spaces, for `<<` as well as `<<-`. */
function isMarker(line: string, marker: string): boolean {
  const at = line.indexOf(marker);
  // Unlike trim(), this agrees with HashiCorp's parser on U+0085 and U+FEFF, and on refusing a stray carriage return.
  return at !== -1 && /^(?:(?!\r)\p{White_Space})*$/u.test(line.slice(0, at) + line.slice(at + marker.length));
}

/** End of the literal text starting at `pos`. Heredoc text stops after each line, so the marker can be looked for. */
function textEnd(text: string, pos: number, quoted: boolean): number {
  let i = pos;
  while (i < text.length) {
    const char = text[i]!;
    if (char === '$' || char === '%') {
      if (text[i + 1] === '{') return i;
      i += text[i + 1] === char && text[i + 2] === '{' ? 3 : 1;
    } else if (quoted && (char === '"' || char === '\n' || char === '\r')) {
      return i;
    } else if (quoted && char === '\\' && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
      i += 2;
    } else if (!quoted && char === '\n') {
      return i + 1;
    } else if (char === '\r' && text[i + 1] !== '\n') {
      return i;
    } else {
      i++;
    }
  }
  return Math.min(i, text.length);
}

function numberEnd(text: string, start: number): number {
  const digit = (i: number) => text[i]! >= '0' && text[i]! <= '9';
  let i = start;
  for (;;) {
    if (digit(i) || text[i] === '.') i++;
    else if (text[i] !== 'e' && text[i] !== 'E') break;
    else if (digit(i + 1)) i += 2;
    else if ((text[i + 1] === '+' || text[i + 1] === '-') && digit(i + 2)) i += 3;
    else break;
  }
  // A trailing dot belongs to what follows: `a.0.b`, `[for x in y : 1...]`.
  while (text[i - 1] === '.') i--;
  return i;
}
