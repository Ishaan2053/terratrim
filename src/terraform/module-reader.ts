import { posix } from 'node:path';
import { attempt, Refused } from '../core/refused.js';
import type { FileSet } from '../core/types.js';
import type { Attribute, Block, HclFile } from '../hcl/ast.js';
import { HclSyntaxError } from '../hcl/ast.js';
import { parseHcl } from '../hcl/index.js';
import { isModuleFile, isTerraformPath } from './files.js';
import { at, type Located, rejectRepeatedAttributes } from './syntax.js';

/** One directory of `.tf` files. Shared by every call to it. */
export interface ModuleDir {
  files: HclFile[];
  resources: Map<string, Located<Block>>;
  calls: Map<string, Located<Block>>;
  variables: Map<string, Located<Block>>;
  locals: Map<string, Located<Attribute>>;
}

/** Files Terraform or OpenTofu would merge in, which we never parse. */
const UNPARSED = /(^|_)override\.tf$|\.tf\.json$|\.tofu(\.json)?$/;

/** Reads and parses the files of a repository, each at most once. */
export class ModuleReader {
  private readonly parsed = new Map<string, HclFile | Refused>();
  private readonly dirs = new Map<string, ModuleDir | Refused>();
  /** Every directory with Terraform files, and their paths in order. Includes files that were not read. */
  readonly pathsByDir: ReadonlyMap<string, string[]>;

  readonly unread: NonNullable<FileSet['unread']>;

  /** What `before` knows about a file or directory is used again if its content is the same. */
  constructor(
    readonly files: FileSet,
    private readonly before?: ModuleReader,
  ) {
    this.unread = files.unread ?? new Map();
    this.pathsByDir = Map.groupBy([...files.keys(), ...this.unread.keys()].filter(isTerraformPath).sort(), (path) =>
      posix.dirname(path),
    );
  }

  /** The files that configure the module in `dir`, read or not. */
  moduleFiles(dir: string): string[] {
    return (this.pathsByDir.get(dir) ?? []).filter(isModuleFile);
  }

  has(path: string): boolean {
    return this.files.has(path) || this.unread.has(path);
  }

  /** What Terraform would read at `path`. A link is only followed to a file that we have anyway. */
  private content(path: string): string | null {
    return this.files.get(path) ?? this.files.get(this.unread.get(path)?.target ?? '') ?? null;
  }

  /** Content to search for names, even where it cannot be parsed. Null if we have nothing. */
  text(path: string): string | null {
    return this.content(path) ?? this.unread.get(path)?.text ?? null;
  }

  /** The symbolic link that hides `dir`, if there is one. */
  linkAbove(dir: string): string | null {
    for (let path = dir; path !== '.' && path !== '..'; path = posix.dirname(path)) {
      if (this.unread.has(path)) return path;
    }
    return null;
  }

  parse(path: string): HclFile {
    let result = this.parsed.get(path);
    if (!result) {
      const content = this.content(path);
      if (content === null) {
        const reason = this.unread.get(path)?.reason ?? 'missing';
        throw new Refused('untraceable-expression', `${path} is ${reason} and is not read`);
      }
      result = this.before?.content(path) === content ? this.before.parsed.get(path) : undefined;
      try {
        result ??= parseHcl(path, content);
      } catch (error) {
        if (!(error instanceof HclSyntaxError)) throw error;
        result = new Refused('parse-error', error.message);
      }
      this.parsed.set(path, result);
    }
    if (result instanceof Refused) throw result;
    return result;
  }

  dir(dir: string): ModuleDir {
    let result = this.dirs.get(dir);
    if (!result) {
      const known = this.isUnchanged(dir) ? this.before?.dirs.get(dir) : undefined;
      result = known ?? attempt(() => this.readDir(dir));
      this.dirs.set(dir, result);
    }
    if (result instanceof Refused) throw result;
    return result;
  }

  private isUnchanged(dir: string): boolean {
    const paths = this.pathsByDir.get(dir) ?? [];
    const before = this.before?.pathsByDir.get(dir) ?? [];
    return (
      paths.length === before.length &&
      paths.every((path, i) => path === before[i] && this.content(path) === this.before?.content(path))
    );
  }

  private readDir(dir: string): ModuleDir {
    const paths = this.pathsByDir.get(dir) ?? [];
    const unparsed = paths.find((path) => UNPARSED.test(posix.basename(path)));
    if (unparsed) {
      throw new Refused('untraceable-expression', `${unparsed} can change this configuration and is not read`);
    }
    const files = paths.filter((path) => path.endsWith('.tf')).map((path) => this.parse(path));
    if (files.length === 0) {
      const link = this.linkAbove(dir);
      const detail = link ? `${link} is a symbolic link and is not followed` : `No Terraform files in "${dir}"`;
      throw new Refused('untraceable-expression', detail);
    }

    const module: ModuleDir = {
      files,
      resources: new Map(),
      calls: new Map(),
      variables: new Map(),
      locals: new Map(),
    };
    const add = <T extends Block | Attribute>(to: Map<string, Located<T>>, key: string, file: HclFile, node: T) => {
      const first = to.get(key);
      if (first) {
        throw new Refused(
          'untraceable-expression',
          `${key} is defined twice, at ${at(first.file, first.node)} and ${at(file, node)}`,
        );
      }
      to.set(key, { file, node });
    };
    for (const file of files) {
      rejectRepeatedAttributes(file, file.body);
      for (const block of file.body.blocks) {
        const name = block.labels[0] ?? '';
        if (block.type === 'resource') add(module.resources, block.labels.join('.'), file, block);
        else if (block.type === 'module') add(module.calls, name, file, block);
        else if (block.type === 'variable') add(module.variables, name, file, block);
        else if (block.type === 'locals') for (const a of block.body.attributes) add(module.locals, a.name, file, a);
      }
    }
    return module;
  }
}
