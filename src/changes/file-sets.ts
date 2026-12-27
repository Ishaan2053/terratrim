import { isDeepStrictEqual } from 'node:util';
import type { FileSet, SourceEdit } from '../core/types.js';

export function sameFiles(a: FileSet, b: FileSet): boolean {
  if (a === b) return true;
  if (a.size !== b.size || ![...a].every(([path, content]) => b.get(path) === content)) return false;
  // What could not be read can still lead to a refusal.
  return isDeepStrictEqual(a.unread ?? new Map(), b.unread ?? new Map());
}

export function pick(files: FileSet, paths: Iterable<string>): FileSet {
  const wanted = new Set(paths);
  return new Map([...files].filter(([path]) => wanted.has(path)));
}

/** Edits that turn the edited files back into `base`. */
export function invert(base: FileSet, edits: readonly SourceEdit[]): SourceEdit[] {
  const shift = new Map<string, number>();
  return [...edits]
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map(({ file, start, end, replacement }) => {
      const offset = shift.get(file) ?? 0;
      shift.set(file, offset + replacement.length - (end - start));
      return {
        file,
        start: start + offset,
        end: start + offset + replacement.length,
        replacement: (base.get(file) ?? '').slice(start, end),
      };
    });
}
