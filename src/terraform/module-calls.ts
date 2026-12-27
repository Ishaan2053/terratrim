import { posix } from 'node:path';
import { attempt, Refused } from '../core/refused.js';
import type { Block } from '../hcl/ast.js';
import type { ModuleReader } from './module-reader.js';
import { attributeOf, cleanDir } from './syntax.js';

/** A use of a directory of this repository through the repository's own URL. */
interface UrlCall {
  caller: string;
  dir: string;
  source: string;
}

/** A version tag or a commit, which no edit can reach. */
const FIXED_REF = /^(tags\/.+|v?\d+(\.\d+)+\S*|[0-9a-f]{7,40})$/;

/** Which directories use which others as a module, anywhere in the repository. Our root module is only one of them. */
export class ModuleCalls {
  private readonly callers = new Map<string, Set<string>>();
  private readonly byUrl: UrlCall[] = [];
  /** Files that may contain calls we cannot see. */
  readonly unknown: string[] = [];

  constructor(private readonly modules: ModuleReader) {
    for (const dir of modules.pathsByDir.keys()) {
      if (dir.split('/').includes('.terraform')) continue;
      for (const source of this.sourcesIn(dir)) {
        const target = localSource(source, dir);
        if (target !== null) this.callers.set(target, (this.callers.get(target) ?? new Set()).add(dir));
        else this.addUrl(source, dir);
      }
    }
  }

  isCalled(dir: string): boolean {
    return this.callers.has(dir);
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

  private sourcesIn(dir: string): string[] {
    const module = attempt(() => this.modules.dir(dir));
    if (!(module instanceof Refused)) {
      return [...module.calls.values()].map(({ node }) => sourceOf(node)).filter((source) => source !== null);
    }
    return this.modules.moduleFiles(dir).flatMap((path) => {
      const text = this.modules.text(path);
      if (text === null) this.unknown.push(path);
      return [...(text ?? '').matchAll(/\bsource"?\s*[=:]\s*"([^"]*)"/g)].map((match) => match[1] ?? '');
    });
  }

  private addUrl(source: string, caller: string): void {
    const url = gitSource(source);
    if (!url) return;
    const { repository } = this.modules.files;
    if (repository) {
      if (url.repository.toLowerCase() !== repository.name.toLowerCase()) return;
      // Another ref is a tag, a commit or a branch that our edit does not reach.
      if (url.ref !== null && url.ref !== repository.baseBranch) return;
    } else if (url.ref !== null && FIXED_REF.test(url.ref)) return;
    this.byUrl.push({ caller, dir: url.dir, source });
  }
}

export function sourceOf(call: Block): string | null {
  const source = attributeOf(call, 'source')?.value;
  return source?.kind === 'string' ? source.value : null;
}

export function localSource(source: string | null, dir: string): string | null {
  return source !== null && /^\.\.?\//.test(source) ? cleanDir(posix.join(dir, source)) : null;
}

/** Reads `git::https://host/owner/name.git//dir?ref=x`, `git@host:owner/name.git//dir` and `github.com/owner/name//dir`. */
function gitSource(source: string): { repository: string; dir: string; ref: string | null } | null {
  if (!/^(git::|git@|github\.com\/)/.test(source)) return null;
  const [address = '', query] = source.replace(/^git::/, '').split('?');
  const [repository = '', dir = '.'] = address.replace(/^\w+:\/\//, '').split('//');
  const [, name] = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?\/?$/.exec(repository) ?? [];
  return name === undefined
    ? null
    : { repository: name, dir: cleanDir(dir), ref: new URLSearchParams(query).get('ref') };
}
