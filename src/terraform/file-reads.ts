import { posix } from 'node:path';
import { type TokenType, tokenize } from '../hcl/lexer.js';
import { isWithin } from './files.js';
import type { ModuleReader } from './module-reader.js';

const FUNCTION = /^(file|filebase64|templatefile|fileset|file(base64)?(md5|sha1|sha256|sha512))$/;
/** Arguments of `archive_file` and `local_file`, whose output changes with the files. */
const ARGUMENT = /^(source_dir|source_file|filename)$/;
const ANY_READ = /\b(file\w*|templatefile)\s*\(|\b(source_dir|source_file|filename)\b/;
const SOURCE_NAME = /\.(tf|tfvars)(?!\w|\.json)/;
const OPENING = new Set<TokenType>(['(', '[', '{', 'interpolation', 'directive', 'quote-open', 'heredoc-open']);
const CLOSING = new Set<TokenType>([')', ']', '}', 'template-end', 'quote-close', 'heredoc-close']);

/** Stand for `path.module` and for text that is not known. */
const [MODULE, UNKNOWN] = ['\u0001', '\0'];

interface FileRead {
  place: string;
  dir: string;
  /** As written, with `MODULE` and `UNKNOWN` in it. */
  path: string;
  /** Takes every file that fits, so that an unknown part is no name but a pattern. */
  many: boolean;
}

/** Where the configurations of the repository read files, which can be the files that we edit. */
export class FileReads {
  private readonly reads: FileRead[] = [];
  private knownNames: boolean | null = null;

  constructor(private readonly modules: ModuleReader) {
    for (const path of [...modules.pathsByDir.values()].flat()) {
      const text = modules.text(path) ?? '';
      if (ANY_READ.test(text)) this.reads.push(...readsIn(path, text));
    }
  }

  /** The first place that may read `file`. */
  of(file: string): string | null {
    const found = this.reads.find(
      (read) => mayMean(read, file) && (read.many || !read.path.includes(UNKNOWN) || this.namesSource()),
    );
    return found?.place ?? null;
  }

  /** Whether any string ends like the name of a Terraform file. Without one, no computed path leads to such a file. */
  private namesSource(): boolean {
    this.knownNames ??= [...this.modules.pathsByDir.values()].flat().some((path) => {
      const text = this.modules.text(path) ?? '';
      if (!SOURCE_NAME.test(text)) return false;
      const tokens = tokenize(text);
      const strings = tokens.filter(({ type }) => type === 'text');
      return tokens.at(-1)?.type === 'invalid' || strings.some((t) => SOURCE_NAME.test(text.slice(t.start, t.end)));
    });
    return this.knownNames;
  }
}

function readsIn(file: string, text: string): FileRead[] {
  const all = tokenize(text);
  const dir = posix.dirname(file);
  // JSON, or damaged.
  if (all.at(-1)?.type === 'invalid') return [{ place: file, dir, path: UNKNOWN, many: true }];
  const word = (index: number) => text.slice(all[index]?.start, all[index]?.end);
  const reads: FileRead[] = [];
  for (const [i, { type, start }] of all.entries()) {
    if (type !== 'ident') continue;
    const name = word(i);
    const next = all[i + 1]?.type;
    const isCall = next === '(' && FUNCTION.test(name);
    if (!isCall && !(next === '=' && ARGUMENT.test(name))) continue;
    const [first = UNKNOWN, second = UNKNOWN] = argumentsFrom(i + 2, isCall);
    const place = `${file}:${text.slice(0, start).split('\n').length}`;
    const pattern = second.replace(/[*?]|\[[^\]]*\]|\{[^}]*\}/g, UNKNOWN);
    const path = name === 'fileset' ? `${first}/${pattern}` : name === 'source_dir' ? `${first}/${UNKNOWN}` : first;
    reads.push({ place, dir, path, many: path !== first });
  }
  return reads;

  /** The arguments of a call, or the one value of an attribute. */
  function argumentsFrom(from: number, isCall: boolean): string[] {
    const found: string[] = [];
    let depth = 0;
    let start = from;
    for (let i = from; i < all.length; i++) {
      const { type } = all[i]!;
      const ends = depth === 0 && (isCall ? type === ',' || type === ')' : type === 'newline' || type === '}');
      if (ends) {
        found.push(pathOf(start, i));
        if (type !== ',') return found;
        start = i + 1;
      } else if (OPENING.has(type)) depth++;
      else if (CLOSING.has(type)) depth--;
    }
    return found;
  }

  function pathOf(from: number, to: number): string {
    const tokens = all.slice(from, to).filter(({ type }) => type !== 'newline');
    const [first, last] = [tokens[0], tokens.at(-1)];
    if (first?.type !== 'quote-open') return known(tokens.map((t) => text.slice(t.start, t.end)).join(''));
    let path = '';
    let depth = 0;
    let inner = '';
    for (const token of tokens.slice(1)) {
      const written = text.slice(token.start, token.end);
      if (depth === 0 && token.type === 'quote-close') return token === last ? path : UNKNOWN;
      if (depth === 0 && token.type === 'text') path += written.replace(/\\.|\$\$|%%/g, UNKNOWN);
      else if (OPENING.has(token.type)) {
        if (depth++ === 0) inner = '';
        else inner += written;
      } else if (CLOSING.has(token.type) && --depth === 0) path += known(inner);
      else inner += written;
    }
    return UNKNOWN;
  }
}

function known(expression: string): string {
  if (expression === 'path.module') return MODULE;
  return expression === 'path.root' || expression === 'path.cwd' ? '.' : UNKNOWN;
}

function mayMean({ path, dir }: FileRead, file: string): boolean {
  const extension = /\.([^./\0]*)$/.exec(path)?.[1];
  if (extension !== undefined && !/^(tf|tfvars)$/i.test(extension)) return false;
  const unknown = path.indexOf(UNKNOWN);
  const fixed = unknown < 0 ? path : path.slice(0, path.lastIndexOf('/', unknown) + 1);
  if (fixed.startsWith(MODULE)) {
    const target = posix.join(dir, fixed.slice(1));
    return unknown < 0 ? target === file : isWithin(file, target.replace(/(?<=.)\/$/, ''));
  }
  // Nothing says in which directory Terraform runs, so only the end of the path counts.
  const end = posix.normalize(fixed).replace(/^(\.{0,2}\/)+|^\.$/, '');
  return unknown < 0 ? `/${file}`.endsWith(`/${end}`) : `/${file}`.includes(end === '' ? '/' : `/${end}`);
}
