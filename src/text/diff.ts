interface Hunk {
  /** Lines `[aStart, aEnd)` of the old text became `[bStart, bEnd)` of the new one. */
  aStart: number;
  aEnd: number;
  bStart: number;
  bEnd: number;
}

const CONTEXT = 3;
const NO_NEWLINE = '\\ No newline at end of file\n';

export function unifiedDiff(path: string, before: string, after: string): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const groups: Hunk[][] = [];
  for (const hunk of diffLines(a, b)) {
    const group = groups.at(-1);
    if (group && hunk.aStart - group.at(-1)!.aEnd <= CONTEXT * 2) group.push(hunk);
    else groups.push([hunk]);
  }
  if (groups.length === 0) return '';

  const show = (mark: string, line: string) => `${mark}${line}${line.endsWith('\n') ? '' : `\n${NO_NEWLINE}`}`;
  const out = [`--- a/${path}\n+++ b/${path}\n`];
  for (const group of groups) {
    const first = group[0]!;
    const last = group.at(-1)!;
    const lead = Math.min(CONTEXT, first.aStart);
    const [aFrom, bFrom] = [first.aStart - lead, first.bStart - lead];
    const aTo = Math.min(a.length, last.aEnd + CONTEXT);
    const bTo = last.bEnd + (aTo - last.aEnd);
    out.push(`@@ -${span(aFrom, aTo)} +${span(bFrom, bTo)} @@\n`);
    let at = aFrom;
    for (const hunk of group) {
      for (const line of a.slice(at, hunk.aStart)) out.push(show(' ', line));
      for (const line of a.slice(hunk.aStart, hunk.aEnd)) out.push(show('-', line));
      for (const line of b.slice(hunk.bStart, hunk.bEnd)) out.push(show('+', line));
      at = hunk.aEnd;
    }
    for (const line of a.slice(at, aTo)) out.push(show(' ', line));
  }
  return out.join('');
}

/** Three-way merge by line, as git would do it. Null on a conflict. */
export function merge3(base: string, ours: string, theirs: string): string | null {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const [o, a, b] = [base, ours, theirs].map(splitLines) as [string[], string[], string[]];
  const edits = [
    ...diffLines(o, a).map((hunk) => ({ hunk, lines: a.slice(hunk.bStart, hunk.bEnd) })),
    ...diffLines(o, b).map((hunk) => ({ hunk, lines: b.slice(hunk.bStart, hunk.bEnd) })),
  ].sort((x, y) => x.hunk.aStart - y.hunk.aStart || x.hunk.aEnd - y.hunk.aEnd);

  const out: string[] = [];
  let at = 0;
  let previous: (typeof edits)[number] | undefined;
  for (const edit of edits) {
    const { aStart, aEnd } = edit.hunk;
    if (previous && aStart <= previous.hunk.aEnd) {
      const same =
        aStart === previous.hunk.aStart &&
        aEnd === previous.hunk.aEnd &&
        edit.lines.join('') === previous.lines.join('');
      if (same) continue;
      return null;
    }
    out.push(...o.slice(at, aStart), ...edit.lines);
    at = aEnd;
    previous = edit;
  }
  return [...out, ...o.slice(at)].join('');
}

function span(from: number, to: number): string {
  const count = to - from;
  // An empty range names the line before it.
  return count === 1 ? String(from + 1) : `${count === 0 ? from : from + 1},${count}`;
}

/** Lines keep their newline, so a missing one at the end counts as a difference. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Longest common subsequence after trimming what both ends share, which leaves little to compare for our edits. */
function diffLines(a: string[], b: string[]): Hunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let [aEnd, bEnd] = [a.length, b.length];
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const rows = aEnd - start;
  const columns = bEnd - start;
  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      common[i * width + j] =
        a[start + i] === b[start + j]
          ? common[(i + 1) * width + j + 1]! + 1
          : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }

  const hunks: Hunk[] = [];
  let [i, j] = [0, 0];
  while (i < rows || j < columns) {
    if (i < rows && j < columns && a[start + i] === b[start + j]) {
      i++;
      j++;
      continue;
    }
    const [fromA, fromB] = [i, j];
    while ((i < rows || j < columns) && !(i < rows && j < columns && a[start + i] === b[start + j])) {
      if (j >= columns || (i < rows && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) i++;
      else j++;
    }
    hunks.push({ aStart: start + fromA, aEnd: start + i, bStart: start + fromB, bEnd: start + j });
  }
  return hunks;
}
