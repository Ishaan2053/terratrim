import { attempt, Refused } from '../core/refused.js';
import type { Block, Reference } from '../hcl/ast.js';
import type { Scope } from './configuration.js';
import type { ModuleReader } from './module-reader.js';
import { at, attributeOf, attributesIn, nameOf } from './syntax.js';

/** Stands for everything in a module, which waits for what the call itself refers to. */
const ALL = '*';

interface Wait {
  place: string;
  /** Waits for these alone. */
  direct: Set<string>;
  /** Waits for these and for everything they depend on. */
  through: string[];
}

/**
 * Terraform reads a data source during the apply, and so knows nothing about it in the plan, if a resource that it waits
 * for will change. Whatever uses the data source may then be updated or replaced. It waits for resources that it refers
 * to directly, and for all that is behind its `depends_on` and that of the modules around it. That includes what the
 * providers of those resources refer to. With a condition, it waits for all that is behind itself.
 * https://github.com/hashicorp/terraform/blob/main/internal/terraform/transform_reference.go
 */
export class DataSources {
  private readonly waits: Wait[] = [];
  private readonly dependents = new Map<string, Set<string>>();

  constructor(
    private readonly modules: ModuleReader,
    root: Scope,
  ) {
    this.visit(root, null);
  }

  /** The place of a data source, or of a module with one, that waits for `resource` in `scope`. */
  waitingFor(scope: Scope, resource: string): string | null {
    const changed = idOf(scope, resource);
    let reached: Set<string> | null = null;
    for (const { place, direct, through } of this.waits) {
      if (direct.has(changed)) return place;
      if (through.length === 0) continue;
      reached ??= this.reachedFrom(changed);
      if (through.some((id) => reached?.has(id))) return place;
    }
    return null;
  }

  private reachedFrom(id: string): Set<string> {
    const reached = new Set([id]);
    // A set also visits what is added while it is being walked.
    for (const next of reached) for (const dependent of this.dependents.get(next) ?? []) reached.add(dependent);
    return reached;
  }

  private visit(scope: Scope, parent: Scope | null): void {
    const module = attempt(() => this.modules.dir(scope.dir));
    if (module instanceof Refused) return;
    const all = idOf(scope, ALL);
    const add = (name: string, references: readonly Reference[]) => {
      const id = idOf(scope, name);
      for (const reference of references) this.link(targetOf(scope, reference), id);
      this.link(all, id);
      if (parent) this.link(id, idOf(parent, `module.${scope.path.at(-1)}`));
    };
    if (parent) this.link(idOf(parent, ALL), all);

    for (const file of module.files) {
      for (const block of file.body.blocks) {
        if (block.type === 'locals') {
          for (const { name, value } of block.body.attributes) add(`local.${name}`, value.references);
          continue;
        }
        const references = [...attributesIn(block.body)].flatMap(({ attribute }) => attribute.value.references);
        const dependsOn = attributeOf(block, 'depends_on')?.value.references ?? [];
        const ids = (of: readonly Reference[]) => of.map((reference) => targetOf(scope, reference));
        add(nameOf(block), references);
        // Any resource may use it, also in the modules below.
        if (block.type === 'provider') this.link(idOf(scope, nameOf(block)), all);
        if (block.type === 'data') {
          const through = hasConditions(block) ? [idOf(scope, nameOf(block))] : ids(dependsOn);
          this.waits.push({ place: at(file, block), direct: new Set(ids(references)), through });
        }
        if (block.type !== 'module') continue;
        const child = scope.children.get(block.labels[0] ?? '');
        if (dependsOn.length > 0 && (!child || this.hasData(child))) {
          this.waits.push({ place: at(file, block), direct: new Set(), through: ids(dependsOn) });
        }
        if (!child) continue;
        for (const { name, value } of block.body.attributes) {
          const isMeta = ['depends_on', 'for_each', 'count'].includes(name);
          for (const id of ids(value.references)) this.link(id, idOf(child, isMeta ? ALL : `var.${name}`));
        }
        this.visit(child, scope);
      }
    }
  }

  private link(from: string, to: string): void {
    const dependents = this.dependents.get(from);
    if (dependents) dependents.add(to);
    else this.dependents.set(from, new Set([to]));
  }

  /** Also true for a module that cannot be read. */
  private hasData({ dir, children }: Scope): boolean {
    const module = attempt(() => this.modules.dir(dir));
    if (module instanceof Refused || module.calls.size > children.size) return true;
    const own = module.files.some(({ body }) => body.blocks.some(({ type }) => type === 'data'));
    return own || [...children.values()].some((child) => this.hasData(child));
  }
}

function idOf({ path }: Scope, name: string): string {
  return JSON.stringify([...path, name]);
}

function targetOf(scope: Scope, { path }: Reference): string {
  const [first, second = '', third] = path[0] === 'resource' ? path.slice(1) : path;
  const child = first === 'module' && third !== undefined ? scope.children.get(second) : undefined;
  if (child) return idOf(child, `output.${third}`);
  return idOf(scope, [first, second, ...(first === 'data' ? [third] : [])].join('.'));
}

function hasConditions({ body }: Block): boolean {
  const inner = body.blocks.filter(({ type }) => type === 'lifecycle').flatMap((block) => block.body.blocks);
  return inner.some(({ type }) => type === 'precondition' || type === 'postcondition');
}
