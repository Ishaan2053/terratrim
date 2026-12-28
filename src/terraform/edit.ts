import type { FileSet, SourceEdit } from '../core/types.js';

/** Returns only the files whose content changed. Throws on edits that overlap or do not fit the file. */
export function applyEdits(files: FileSet, edits: SourceEdit[]): FileSet {
  const changed = new Map<string, string>();
  for (const [file, own] of byFile(edits)) {
    const before = files.get(file);
    if (before === undefined) throw new Error(`Cannot edit ${file}: no such file`);
    let after = '';
    let at = 0;
    for (const edit of own) {
      if (edit.start < at) throw new Error(`Overlapping edits in ${file} at offset ${edit.start}`);
      if (edit.end < edit.start || edit.end > before.length) {
        throw new Error(`Edit outside ${file}: ${edit.start}-${edit.end}`);
      }
      after += before.slice(at, edit.start) + edit.replacement;
      at = edit.end;
    }
    after += before.slice(at);
    if (after !== before) changed.set(file, after);
  }
  return changed;
}

/**
 * Undoes `edits` in `head`, which may have moved on since. A region is found again by its exact lines plus the blocks
 * that enclose it, and must be unique both then and now. Otherwise null: a person has to decide.
 */
export function planRevert(base: FileSet, edits: SourceEdit[], head: FileSet): FileSet | null {
  const reverted = new Map<string, string>();
  const edited = applyEdits(base, edits);
  for (const [file, own] of byFile(edits)) {
    const before = base.get(file);
    const after = edited.get(file);
    if (before === undefined || after === undefined) continue;
    const now = head.get(file);
    if (now === undefined) return null;
    const content = now === after ? before : revertFile(before, after, own, now);
    if (content === null) return null;
    reverted.set(file, content);
  }
  return reverted;
}

/** Edits, and the files they were made for. */
export interface SourceChange {
  files: FileSet;
  edits: SourceEdit[];
}

/**
 * Whether git could merge only one of two changes into `head`. It reports a conflict for edits on the same or adjacent
 * lines, and none if an unchanged line lies between them. A change whose lines are no longer in `head` conflicts with what
 * is there already, whatever becomes of the other, so that does not count.
 */
export function wouldConflict(head: FileSet, one: SourceChange, other: SourceChange): boolean {
  const [ours, theirs] = [editedLines(one, head), editedLines(other, head)];
  if (!ours || !theirs) return false;
  return ours.some((a) => theirs.some((b) => a.file === b.file && a.first <= b.last + 1 && b.first <= a.last + 1));
}

/** The lines of `head` that the edits would replace. Null if one of them cannot be found for certain. */
function editedLines({ files, edits }: SourceChange, head: FileSet): (Lines & { file: string })[] | null {
  const found: (Lines & { file: string })[] = [];
  for (const [file, own] of byFile(edits)) {
    const before = files.get(file);
    const now = head.get(file);
    if (before === undefined || now === undefined) return null;
    const lines = changedRegions(before, own).map(({ oldFirst, oldLast }) => ({ first: oldFirst, last: oldLast }));
    const places = locate(before, lines, now);
    if (!places) return null;
    found.push(...lines.map(({ first, last }, i) => ({ file, first: places[i]!, last: places[i]! + last - first })));
  }
  return found;
}

function revertFile(before: string, after: string, edits: SourceEdit[], now: string): string | null {
  const oldLines = splitLines(before);
  const regions = changedRegions(before, edits);
  const places = locate(
    after,
    regions.map(({ newFirst, newLast }) => ({ first: newFirst, last: newLast })),
    now,
  );
  if (!places) return null;
  const splices = regions.map(({ oldFirst, oldLast, newFirst, newLast }, i) => ({
    at: places[i]!,
    remove: newLast - newFirst + 1,
    insert: oldLines.slice(oldFirst, oldLast + 1),
  }));
  splices.sort((a, b) => b.at - a.at);
  if (splices.some((s, i) => i > 0 && s.at + s.remove > splices[i - 1]!.at)) return null;

  const raw = now.split('\n');
  const eol = now.includes('\r\n') ? '\r' : '';
  for (const { at, remove, insert } of splices) {
    const lastEol = raw[at + remove - 1]?.endsWith('\r') ? '\r' : '';
    raw.splice(at, remove, ...insert.map((line, i) => line + (i === insert.length - 1 ? lastEol : eol)));
  }
  return raw.join('\n');
}

interface Lines {
  first: number;
  last: number;
}

interface Region {
  oldFirst: number;
  oldLast: number;
  newFirst: number;
  newLast: number;
}

/** Whole-line regions touched by the edits, before and after. Edits that meet on a line share a region. */
function changedRegions(before: string, edits: SourceEdit[]): Region[] {
  const regions: Region[] = [];
  let shift = 0;
  for (const edit of edits) {
    const oldFirst = newlines(before.slice(0, edit.start));
    const oldLast = oldFirst + newlines(before.slice(edit.start, edit.end));
    const newFirst = oldFirst + shift;
    const newLast = newFirst + newlines(edit.replacement);
    shift += newLast - newFirst - (oldLast - oldFirst);
    const previous = regions.at(-1);
    if (previous && previous.oldLast >= oldFirst) {
      previous.oldLast = oldLast;
      previous.newLast = newLast;
    } else {
      regions.push({ oldFirst, oldLast, newFirst, newLast });
    }
  }
  return regions;
}

/** Where these lines of `text` start in `now`. Null unless each range is there exactly once, then as well as now. */
function locate(text: string, ranges: Lines[], now: string): number[] | null {
  if (text === now) return ranges.map(({ first }) => first);
  const lines = splitLines(text);
  const nowLines = splitLines(now);
  const scopes = lineScopes(text);
  const nowScopes = lineScopes(now);
  if (!scopes || !nowScopes) return null;
  const places: number[] = [];
  for (const { first, last } of ranges) {
    const wanted = lines.slice(first, last + 1);
    const scope = scopes[first];
    if (!scope || find(lines, scopes, wanted, scope).length !== 1) return null;
    const found = find(nowLines, nowScopes, wanted, scope);
    if (found.length !== 1) return null;
    places.push(found[0]!);
  }
  return places;
}

function find(lines: string[], scopes: string[], wanted: string[], scope: string): number[] {
  return lines.flatMap((_, i) =>
    scopes[i] === scope && wanted.every((line, offset) => lines[i + offset] === line) ? [i] : [],
  );
}

/** List items and call arguments are known only by position, which later work may shift. */
const UNNAMED = '';

/**
 * For each line, the openings that enclose its start, e.g. `resource "aws_instance" "web"`. Two blocks often contain
 * the same line, so the text alone does not identify it. Null when the brackets do not balance.
 */
function lineScopes(text: string): string[] | null {
  const scopes = ['[]'];
  const stack: { opener: string; label: string }[] = [];
  let lineStart = 0;
  let i = 0;
  const newline = () => {
    lineStart = i + 1;
    scopes.push(stack.every((s) => s.opener === '{') ? JSON.stringify(stack.map((s) => s.label)) : UNNAMED);
  };
  const inString = () => stack.at(-1)?.opener === '"';

  for (; i < text.length; i++) {
    const c = text[i]!;
    const two = text.slice(i, i + 2);
    if (c === '\n') {
      newline();
    } else if (inString()) {
      if (c === '\\') i++;
      else if (two === '$$' || two === '%%') i += text[i + 2] === '{' ? 2 : 0;
      else if (c === '"') stack.pop();
      else if (two === '${' || two === '%{') {
        stack.push({ opener: '{', label: two });
        i++;
      }
    } else if (c === '#' || two === '//') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (two === '/*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return null;
      for (; i < end; i++) if (text[i] === '\n') newline();
      i = end + 1;
    } else if (two === '<<') {
      const tag = /^<<-?([^\s"]+)\r?\n/.exec(text.slice(i, i + 200))?.[1];
      if (tag === undefined) continue;
      do {
        i = text.indexOf('\n', i);
        if (i < 0) return null;
        newline();
        i++;
      } while (lineAt(text, i).trim() !== tag);
      i += lineAt(text, i).length - 1;
    } else if (c === '"') {
      stack.push({ opener: '"', label: '"' });
    } else if (c === '{' || c === '[' || c === '(') {
      stack.push({ opener: c, label: text.slice(lineStart, i).trim().replace(/\s+/g, ' ') });
    } else if (c === '}' || c === ']' || c === ')') {
      const open = stack.pop();
      if (open?.opener !== { '}': '{', ']': '[', ')': '(' }[c]) return null;
    }
  }
  return stack.length === 0 ? scopes : null;
}

function lineAt(text: string, start: number): string {
  const end = text.indexOf('\n', start);
  return text.slice(start, end < 0 ? text.length : end);
}

function splitLines(text: string): string[] {
  return text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function newlines(text: string): number {
  return text.split('\n').length - 1;
}

/** Grouped by file and in source order. Edits at the same place keep the order they were given in. */
function byFile(edits: SourceEdit[]): Map<string, SourceEdit[]> {
  const files = Map.groupBy(edits, (edit) => edit.file);
  for (const own of files.values()) own.sort((a, b) => a.start - b.start || a.end - b.end);
  return files;
}
