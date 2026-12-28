import { posix } from 'node:path';
import { attempt, Refused } from '../core/refused.js';
import type { Block } from '../hcl/ast.js';
import { isModuleFile, isWrapperPath } from './files.js';
import type { ModuleReader } from './module-reader.js';
import { at, attributeOf, attributesIn, cleanDir, unwrap } from './syntax.js';

/** A use of a directory of this repository through the repository's own URL. */
interface UrlCall {
  caller: string;
  dir: string;
  source: string;
}

/** A version tag or a commit, which no edit can reach. */
const FIXED_REF = /^(tags\/.+|v?\d+(\.\d+)+\S*|[0-9a-f]{7,40})$/;

/** The blocks of Terragrunt and Terraform Stacks whose `source` is a module. */
const WRAPPERS = new Set(['terraform', 'component', 'module', 'stack', 'unit']);

/** Which directories use which others as a module, anywhere in the repository. Our root module is only one of them. */
export class ModuleCalls {
  /** Directories, and the files of Terragrunt and Terraform Stacks. */
  private readonly callers = new Map<string, Set<string>>();
  private readonly byUrl: UrlCall[] = [];
  /** What may be a call that we cannot see. */
  readonly unknown: string[] = [];

  constructor(private readonly modules: ModuleReader) {
    for (const path of [...modules.pathsByDir.values()].flat()) {
      const isWrapper = isWrapperPath(path);
      if (!isWrapper && !isModuleFile(path)) continue;
      const dir = posix.dirname(path);
      const caller = isWrapper ? path : dir;
      for (const source of this.sourcesIn(path)) {
        const target = localSource(source, dir);
        if (target !== null) this.callers.set(target, (this.callers.get(target) ?? new Set()).add(caller));
        else this.addUrl(source, caller);
      }
    }
  }

  /** Whether another configuration uses `dir` as a module. Terragrunt runs its modules as roots. */
  isCalled(dir: string): boolean {
    return [...(this.callers.get(dir) ?? [])].some((caller) => !isWrapperPath(caller));
  }

  /** `dir` and every directory that calls it, directly or through others. */
  reaching(dir: string): Set<string> {
    const reached = new Set([dir]);
    // A set also visits what is added while it is being walked.
    for (const target of reached) for (const caller of this.callers.get(target) ?? []) reached.add(caller);
    return reached;
  }

  urlCallsTo(dirs: ReadonlySet<string>): UrlCall[] {
    return this.byUrl.filter(({ dir }) => dirs.has(dir));
  }

  private sourcesIn(path: string): string[] {
    const found: string[] = [];
    const file = attempt(() => this.modules.parse(path));
    if (!(file instanceof Refused)) {
      const isWrapper = isWrapperPath(path);
      for (const { attribute, blocks } of attributesIn(file.body)) {
        const type = blocks.at(-1)?.type ?? '';
        if (attribute.name !== 'source' || !(isWrapper ? WRAPPERS.has(type) : type === 'module')) continue;
        const source = unwrap(attribute.value);
        if (source.kind === 'string') found.push(source.value);
        else this.unknown.push(`${at(file, attribute)} has a module source that is not plain text`);
      }
      return found;
    }
    const text = this.modules.text(path);
    if (text === null) this.unknown.push(`${path} is ${this.modules.unread.get(path)?.reason} and is not read`);
    for (const [, written = ''] of (text ?? '').matchAll(/\bsource"?\s*[=:]\s*("[^"]*"|\S)/g)) {
      if (/^"[^\\]*"$/.test(written) && !written.includes('${')) found.push(written.slice(1, -1));
      else this.unknown.push(`${path} cannot be parsed and has a source that is not plain text`);
    }
    return found;
  }

  private addUrl(source: string, caller: string): void {
    const url = gitSource(source);
    if (!url) return;
    const { repository } = this.modules.files;
    if (repository) {
      if (url.repository.toLowerCase() !== repository.name.toLowerCase()) return;
      // Another ref is a tag, a commit or a branch that our edit does not reach.
      if (![null, repository.baseBranch].includes(url.ref)) return;
    } else if (url.ref !== null && FIXED_REF.test(url.ref)) return;
    this.byUrl.push({ caller, dir: url.dir, source });
  }
}

export function sourceOf(call: Block): string | null {
  const attribute = attributeOf(call, 'source');
  const source = attribute && unwrap(attribute.value);
  return source?.kind === 'string' ? source.value : null;
}

/** Terraform accepts backslashes too, on every system. */
export function localSource(source: string | null, dir: string): string | null {
  const path = source?.replaceAll('\\', '/') ?? '';
  return /^\.\.?\//.test(path) ? cleanDir(posix.join(dir, path)) : null;
}

/** What GitHub offers as a download. The directory in it is called after the repository and the ref. */
const ARCHIVE =
  /^https:\/\/github\.com\/([^/]+\/[^/]+)\/archive\/(.+?)\.(?:zip|tar\.gz)(?:\/\/[^/?]+\/?([^?]*))?(?:\?|$)/;

/** Reads `git::https://host/owner/name.git//dir?ref=x`, `git@host:owner/name.git//dir` and `github.com/owner/name//dir`. */
function gitSource(source: string): { repository: string; dir: string; ref: string | null } | null {
  const archive = ARCHIVE.exec(source);
  if (archive) return { repository: archive[1]!, dir: cleanDir(archive[3] ?? '.'), ref: branchOf(archive[2]!) };
  if (!/^(git::|git@|github\.com\/)/.test(source)) return null;
  const [address = '', query] = source.replace(/^git::/, '').split('?');
  const [repository = '', dir = '.'] = address.replace(/^\w+:\/\//, '').split('//');
  const [, name] = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(repository) ?? [];
  return name === undefined
    ? null
    : { repository: name, dir: cleanDir(dir), ref: branchOf(new URLSearchParams(query).get('ref')) };
}

/** Git takes several names for a branch. Null for the default branch. */
function branchOf(ref: string | null): string | null {
  return ref === 'HEAD' ? null : ref?.replace(/^((refs\/)?(heads|remotes\/origin)|origin)\//, '') || null;
}
