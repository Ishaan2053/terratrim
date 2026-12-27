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

function revertFile(before: string, after: string, edits: SourceEdit[], now: string): string | null {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);
  const nowLines = splitLines(now);
  const newScopes = lineScopes(after);
  const nowScopes = lineScopes(now);
  if (!newScopes || !nowScopes) return null;

  const splices: { at: number; remove: number; insert: string[] }[] = [];
  for (const region of changedRegions(before, edits)) {
    const wanted = newLines.slice(region.newFirst, region.newLast + 1);
    const scope = newScopes[region.newFirst];
    if (!scope || find(newLines, newScopes, wanted, scope).length !== 1) return null;
    const places = find(nowLines, nowScopes, wanted, scope);
    const at = places[0];
    if (at === undefined || places.length !== 1) return null;
    splices.push({ at, remove: wanted.length, insert: oldLines.slice(region.oldFirst, region.oldLast + 1) });
  }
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
