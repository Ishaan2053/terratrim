import { posix } from 'node:path';
import { attempt, Refused } from '../core/refused.js';
import type { FileSet } from '../core/types.js';
import { list } from './addresses.js';
import type { ModuleReader } from './module-reader.js';
import { cleanDir } from './syntax.js';

/** What Terraform would read: the files, the root module among them and the var files given to it. */
export interface Source {
  files: FileSet;
  /** Repo-relative directory of the root module. */
  rootDir: string;
  /** Extra var files in precedence order, relative to the repository or else to `rootDir`. */
  varFiles: string[];
}

/** The var files of the root module in Terraform's load order: the last assignment wins. */
export function varFilePaths(modules: ModuleReader, { rootDir, varFiles }: Source): string[] {
  const root = cleanDir(rootDir);
  const named = (pattern: RegExp) =>
    (modules.pathsByDir.get(root) ?? []).filter((path) => pattern.test(posix.basename(path)));
  const configured = varFiles.map((path) => {
    const found = [posix.normalize(path), posix.join(root, path)].find((candidate) => modules.has(candidate));
    if (found === undefined) throw new Refused('untraceable-expression', `Var file ${path} was not found`);
    return found;
  });
  return [
    ...named(/^terraform\.tfvars$/),
    ...named(/^terraform\.tfvars\.json$/),
    ...named(/\.auto\.tfvars(\.json)?$/),
    ...configured,
  ];
}

/** Whether every deployment of the root module loads `path`, and not only the one we were told about. */
export function isSharedVarFile(modules: ModuleReader, source: Source, path: string): boolean {
  // People pass common files first and the file of the environment last.
  return source.varFiles.length === 0 || varFilePaths(modules, source).at(-1) !== path;
}

/** Var files that seem to belong to the root module but are not configured, with the variables each of them sets. */
export function unlistedVarFiles(modules: ModuleReader, source: Source): Map<string, Set<string>> {
  const root = cleanDir(source.rootDir);
  const listed = new Set(varFilePaths(modules, source));
  const found = new Map<string, Set<string>>();
  for (const path of [...modules.pathsByDir.values()].flat()) {
    if (listed.has(path) || !/\.tfvars(\.json)?$/.test(path)) continue;
    const owner = closestModule(modules, posix.dirname(path));
    if (owner === null || owner === root) found.set(path, namesSetIn(modules, path));
  }
  return found;
}

/** The unlisted var files that set `variable`. */
export function varFilesSetting(modules: ModuleReader, source: Source, variable: string): string[] {
  return [...unlistedVarFiles(modules, source)].filter(([, names]) => names.has(variable)).map(([path]) => path);
}

/** For a refusal that a missing `--var-file` would explain. Empty if none would. */
export function varFileHint(paths: string[]): string {
  if (paths.length === 0) return '';
  return `It is set in ${list(paths)}. Pass the one you deploy with as --var-file / varFiles`;
}

function closestModule(modules: ModuleReader, dir: string): string | null {
  if (modules.moduleFiles(dir).length > 0) return dir;
  return dir === '.' ? null : closestModule(modules, posix.dirname(dir));
}

/** Falls back to anything that looks like a name if the file is damaged. */
function namesSetIn(modules: ModuleReader, path: string): Set<string> {
  const text = modules.text(path) ?? '';
  if (path.endsWith('.json')) {
    try {
      return new Set(Object.keys(JSON.parse(text)));
    } catch {
      return new Set([...text.matchAll(/"([\w-]+)"\s*:/g)].map((match) => match[1] ?? ''));
    }
  }
  const file = attempt(() => modules.parse(path));
  if (!(file instanceof Refused)) return new Set(file.body.attributes.map(({ name }) => name));
  return new Set([...text.matchAll(/^\s*([\w-]+)\s*=/gm)].map((match) => match[1] ?? ''));
}
