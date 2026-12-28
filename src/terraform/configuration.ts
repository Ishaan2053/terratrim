import { attempt, Refused } from '../core/refused.js';
import type { ManagedResource, TraceHop } from '../core/types.js';
import type { Attribute, Block, Expression, HclFile } from '../hcl/ast.js';
import { type InstanceKeys, instanceKeys, label } from './addresses.js';
import { DataSources } from './data-sources.js';
import { FileReads } from './file-reads.js';
import { localSource, ModuleCalls, sourceOf } from './module-calls.js';
import { ModuleReader } from './module-reader.js';
import { nestedBlock } from './root-volume.js';
import { at, attributeOf, cleanDir, type Located, lineOf, type Named, rejectRepeatedAttributes } from './syntax.js';
import { isSharedVarFile, type Source, varFileHint, varFilePaths, varFilesSetting } from './var-files.js';

/** One use of a directory: the root, or a particular chain of module calls. */
export interface Scope {
  path: string[];
  dir: string;
  parent: Scope | null;
  children: Map<string, Scope>;
}

/** Where the attributes of a resource are written: its block, or a block nested in it. */
export interface Place extends Located<Block> {
  scope: Scope;
  resource: Block;
  nested: string | null;
  keys: InstanceKeys;
}

/**
 * The place in source that holds a value, independent of how many scopes read it. `path` leads to it inside an object
 * literal, and is empty for a value that stands alone.
 */
export type Holder = { file: string; dir: string; name: string; path: string[] } & (
  | { kind: 'attribute'; type: string; nested: string | null; attribute: string }
  | { kind: 'argument'; call: string }
  | { kind: 'local' | 'default' | 'tfvars' }
);

export interface Setting {
  value: Expression;
  file: HclFile;
  holder: Holder;
  /** Where the value's own references are resolved. */
  scope: Scope;
  /** The resource or module call that the value is written in, whose `for_each` decides what `each` is. */
  block: Block | null;
  hop: TraceHop;
}

/** The root module with every module call below it, and the rules by which a name gets its value there. */
export class Configuration {
  readonly root: Scope;
  readonly modules: ModuleReader;
  private knownCalls: ModuleCalls | null = null;
  private knownReads: FileReads | null = null;
  private knownDataSources: DataSources | null = null;
  private readonly scopes: Scope[] = [];

  /** Give it the reader of an earlier version of the same source, and only what changed since is parsed. */
  constructor(
    readonly source: Source,
    before?: ModuleReader,
  ) {
    this.modules = new ModuleReader(source.files, before);
    this.root = this.enter([], cleanDir(source.rootDir), null);
  }

  private enter(path: string[], dir: string, parent: Scope | null): Scope {
    const scope: Scope = { path, dir, parent, children: new Map() };
    this.scopes.push(scope);
    const module = attempt(() => this.modules.dir(dir));
    if (module instanceof Refused) return scope;
    for (const [name, call] of module.calls) {
      const target = localSource(sourceOf(call.node), dir);
      if (target === null || this.insideItself(scope, target)) continue;
      scope.children.set(name, this.enter([...path, name], target, scope));
    }
    return scope;
  }

  private insideItself(scope: Scope, dir: string): boolean {
    for (let s: Scope | null = scope; s; s = s.parent) if (s.dir === dir) return true;
    return false;
  }

  /** Made when first needed, because it reads the whole repository. */
  get calls(): ModuleCalls {
    this.knownCalls ??= new ModuleCalls(this.modules);
    return this.knownCalls;
  }

  get fileReads(): FileReads {
    this.knownReads ??= new FileReads(this.modules);
    return this.knownReads;
  }

  get dataSources(): DataSources {
    this.knownDataSources ??= new DataSources(this.modules, this.root);
    return this.knownDataSources;
  }

  scopesOf(dir: string): Scope[] {
    return this.scopes.filter((scope) => scope.dir === dir);
  }

  child(scope: Scope, name: string): Scope {
    const call = this.modules.dir(scope.dir).calls.get(name);
    if (!call) throw new Refused('drift', `${label([...scope.path, name])} is in state but not in ${scope.dir}`);
    const child = scope.children.get(name);
    if (child) return child;
    throw new Refused('remote-module', `module.${name} at ${at(call.file, call.node)} does not use a local source`);
  }

  isNullable(scope: Scope, variable: string): boolean {
    const declared = this.modules.dir(scope.dir).variables.get(variable);
    const nullable = declared && attributeOf(declared.node, 'nullable')?.value;
    return !nullable || (nullable.kind === 'bool' && nullable.value);
  }

  /** What gives a variable or local its value in one scope. */
  setting(scope: Scope, kind: Named, name: string): Setting {
    const module = this.modules.dir(scope.dir);
    if (kind === 'local') {
      const local = module.locals.get(name);
      if (!local) throw new Refused('untraceable-expression', `local.${name} is not defined in ${scope.dir}`);
      return {
        value: local.node.value,
        file: local.file,
        scope,
        block: null,
        holder: { kind: 'local', file: local.file.path, dir: scope.dir, name, path: [] },
        hop: hop(local.file, local.node, scope, `local.${name}`),
      };
    }

    const variable = module.variables.get(name);
    if (!variable) throw new Refused('untraceable-expression', `var.${name} is not declared in ${scope.dir}`);
    if (scope.parent) {
      const callName = scope.path.at(-1) ?? '';
      const call = this.modules.dir(scope.parent.dir).calls.get(callName);
      const argument = call && attributeOf(call.node, name);
      if (call && argument) {
        return {
          value: argument.value,
          file: call.file,
          scope: scope.parent,
          block: call.node,
          holder: { kind: 'argument', file: call.file.path, dir: scope.parent.dir, call: callName, name, path: [] },
          hop: hop(call.file, argument, scope, `var.${name}`),
        };
      }
    } else {
      const assigned = this.tfvars(name);
      if (assigned) {
        return {
          value: assigned.node.value,
          file: assigned.file,
          scope,
          block: null,
          holder: { kind: 'tfvars', file: assigned.file.path, dir: scope.dir, name, path: [] },
          hop: hop(assigned.file, assigned.node, scope, `var.${name}`),
        };
      }
    }
    const fallback = attributeOf(variable.node, 'default');
    if (!fallback) {
      const hint = scope.parent ? '' : varFileHint(varFilesSetting(this.modules, this.source, name));
      throw new Refused(
        'untraceable-expression',
        `var.${name} at ${at(variable.file, variable.node)} has no value in the configuration${hint && `. ${hint}`}`,
      );
    }
    return {
      value: fallback.value,
      file: variable.file,
      scope,
      block: null,
      holder: { kind: 'default', file: variable.file.path, dir: scope.dir, name, path: [] },
      hop: hop(variable.file, fallback, scope, `var.${name} default`),
    };
  }

  /** Whether `holder` sets a variable of the root module for every environment that has no var file to override it. */
  isShared({ kind, file, dir }: Holder): boolean {
    if (kind === 'tfvars') return isSharedVarFile(this.modules, this.source, file);
    return kind === 'default' && dir === this.root.dir;
  }

  /** The last assignment wins, in Terraform's load order. */
  private tfvars(name: string): Located<Attribute> | null {
    let winner: Located<Attribute> | null = null;
    for (const path of varFilePaths(this.modules, this.source)) {
      if (path.endsWith('.json')) {
        if (this.modules.text(path)?.includes(JSON.stringify(name)) ?? true) {
          throw new Refused('untraceable-expression', `var.${name} may be set in ${path}, which is not read`);
        }
        continue;
      }
      const file = this.modules.parse(path);
      rejectRepeatedAttributes(file, file.body);
      const node = file.body.attributes.find((attribute) => attribute.name === name);
      if (node) winner = { file, node };
    }
    return winner;
  }
}

export function findPlace(config: Configuration, resource: ManagedResource): Place {
  let scope = config.root;
  for (const name of resource.modulePath) scope = config.child(scope, name);
  const found = config.modules.dir(scope.dir).resources.get(`${resource.type}.${resource.name}`);
  if (!found) throw new Refused('drift', `${resource.address} is in state but not in ${scope.dir}`);
  const nested = nestedBlock(resource);
  const keys = instanceKeys(resource);
  if (nested === null) return { ...found, scope, resource: found.node, nested, keys };
  const { file, node } = found;
  const blocks = node.body.blocks.filter(
    (block) => block.type === nested || (block.type === 'dynamic' && block.labels[0] === nested),
  );
  const [block] = blocks;
  if (!block || blocks.length > 1 || block.type !== nested) {
    throw new Refused(
      'untraceable-expression',
      `No single, plain ${nested} block in the resource at ${at(file, node)}`,
    );
  }
  return { scope, file, node: block, resource: node, nested, keys };
}

export function hop(file: HclFile, node: Attribute, scope: Scope, what: string): TraceHop {
  const where = scope.path.length > 0 ? `${label(scope.path)} → ` : '';
  return { file: file.path, line: lineOf(file, node.range.start), description: where + what };
}
