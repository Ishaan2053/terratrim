import { posix } from 'node:path';
import type {
  AttributeChange,
  FileSet,
  ManagedResource,
  PlannedEdit,
  Recommendation,
  Refusal,
  RefusalCode,
  SourceEdit,
  TraceHop,
} from '../core/types.js';
import type { Attribute, Block, Body, Expression, HclFile } from '../hcl/ast.js';
import { HclSyntaxError } from '../hcl/ast.js';
import { parseHcl } from '../hcl/index.js';
import { applyEdits } from './edit.js';
import { nestedBlock, ROOT_BLOCK, sourceName } from './root-volume.js';

export interface PlanInput {
  files: FileSet;
  /** Repo-relative directory of the root module. */
  rootDir: string;
  /** Extra var files in precedence order, relative to the repository or else to `rootDir`. */
  varFiles: string[];
  resources: ManagedResource[];
  recommendations: Recommendation[];
}

export interface PlanOutput {
  plans: { recommendations: Recommendation[]; plan: PlannedEdit }[];
  refusals: Refusal[];
}

export function planEdits(input: PlanInput): PlanOutput {
  const config = new Config(input.files, input.rootDir, input.varFiles);
  const planner = new Planner(config, input);
  const refusals: Refusal[] = [];
  const refuse = (recommendation: Recommendation, reason: Refused) =>
    refusals.push({ address: recommendation.resource.address, code: reason.code, detail: reason.message });

  let drafts: Draft[] = [];
  for (const recommendation of input.recommendations) {
    const draft = attempt(() => planner.draft(recommendation));
    if (draft instanceof Refused) refuse(recommendation, draft);
    else drafts.push(draft);
  }

  // A shared value can only change if every resource behind it can, so one refusal may cause others.
  for (;;) {
    const possible = new Set(drafts.map((draft) => keyOf(draft.recommendation.resource)));
    const blocked = drafts.filter((draft) => draft.affected.some((r) => !possible.has(keyOf(r))));
    if (blocked.length === 0) break;
    for (const draft of blocked) {
      const others = draft.affected.filter((r) => !possible.has(keyOf(r))).map((r) => r.address);
      refuse(
        draft.recommendation,
        new Refused('shared-source', `Shares its value with ${list(others)}, which cannot be changed`),
      );
    }
    drafts = drafts.filter((draft) => !blocked.includes(draft));
  }

  const plans: PlanOutput['plans'] = [];
  for (const group of groupDrafts(drafts)) {
    const plan = attempt(() => combine(config, input, group));
    if (plan instanceof Refused) for (const draft of group) refuse(draft.recommendation, plan);
    else plans.push({ recommendations: group.map((draft) => draft.recommendation), plan });
  }
  return { plans, refusals };
}

export type ResolvedValue =
  { kind: 'value'; value: string | number } | { kind: 'absent' } | { kind: 'unknown'; refusal: Refusal };

/** What the source says one attribute of a resource should be. The simulated `terraform apply` relies on this. */
export function resolveAttribute(
  source: Pick<PlanInput, 'files' | 'rootDir' | 'varFiles'>,
  resource: ManagedResource,
  name: string,
): ResolvedValue {
  const literal = attempt(() => {
    const config = new Config(source.files, source.rootDir, source.varFiles);
    const place = findPlace(config, resource);
    rejectIgnored(place, [name]);
    const attribute = attributeOf(place.node, sourceName(resource, name));
    return attribute ? config.resolve(place, attribute) : null;
  });
  if (literal instanceof Refused) {
    return {
      kind: 'unknown',
      refusal: { address: resource.address, code: literal.code, detail: literal.message },
    };
  }
  if (literal === null || literal.value.kind === 'null') return { kind: 'absent' };
  return { kind: 'value', value: literal.value.value };
}

/** Thrown inside this module only, and always turned into a refusal. */
class Refused extends Error {
  constructor(
    readonly code: RefusalCode,
    detail: string,
  ) {
    super(detail);
  }
}

function attempt<T>(work: () => T): T | Refused {
  try {
    return work();
  } catch (error) {
    if (error instanceof Refused) return error;
    throw error;
  }
}

// ---------------------------------------------------------------- configuration

interface Located<T> {
  file: HclFile;
  node: T;
}

/** One directory of `.tf` files. Shared by every call to it. */
interface ModuleDir {
  files: HclFile[];
  resources: Map<string, Located<Block>>;
  calls: Map<string, Located<Block>>;
  variables: Map<string, Located<Block>>;
  locals: Map<string, Located<Attribute>>;
}

/** One use of a directory: the root, or a particular chain of module calls. */
interface Scope {
  path: string[];
  dir: string;
  parent: Scope | null;
  children: Map<string, Scope>;
}

/** Where the attributes of a resource are written: its block, or a block nested in it. */
interface Place extends Located<Block> {
  scope: Scope;
  resource: Block;
  nested: string | null;
}

type Named = 'var' | 'local';

/** The place in source that holds a value, independent of how many scopes read it. */
type Holder =
  | { kind: 'attribute'; dir: string; type: string; name: string; nested: string | null; attribute: string }
  | { kind: 'local'; dir: string; name: string }
  | { kind: 'argument'; dir: string; call: string; name: string }
  | { kind: 'default'; dir: string; name: string }
  | { kind: 'tfvars'; dir: string; name: string };

interface Setting {
  value: Expression;
  file: HclFile;
  holder: Holder;
  /** Where the value's own references are resolved. */
  scope: Scope;
  hop: TraceHop;
}

interface Literal {
  value: Expression & { kind: 'string' | 'number' | 'null' };
  file: HclFile;
  holder: Holder;
  hops: TraceHop[];
}

const EDITABLE = new Set(['aws_instance', 'aws_db_instance', 'aws_ebs_volume']);
const MODULE_META = new Set(['source', 'version', 'count', 'for_each', 'providers', 'depends_on']);

/** Blocks that name a resource without reading it. */
const ADDRESS_ONLY = new Set(['moved', 'import', 'removed']);

/** Files Terraform or OpenTofu would merge in, which we do not read. */
const UNREAD = /(^|_)override\.tf$|\.tf\.json$|\.tofu(\.json)?$/;

class Config {
  readonly root: Scope;
  private readonly scopes: Scope[] = [];
  private readonly parsed = new Map<string, HclFile | Refused>();
  private readonly dirs = new Map<string, ModuleDir | Refused>();
  private readonly pathsByDir: Map<string, string[]>;

  constructor(
    private readonly files: FileSet,
    rootDir: string,
    private readonly varFiles: string[],
  ) {
    this.pathsByDir = Map.groupBy([...files.keys()].sort(), (path) => posix.dirname(path));
    this.root = this.enter([], cleanDir(rootDir), null);
  }

  private enter(path: string[], dir: string, parent: Scope | null): Scope {
    const scope: Scope = { path, dir, parent, children: new Map() };
    this.scopes.push(scope);
    const module = attempt(() => this.dir(dir));
    if (module instanceof Refused) return scope;
    for (const [name, call] of module.calls) {
      const target = localSource(call.node, dir);
      if (target === null || this.insideItself(scope, target)) continue;
      scope.children.set(name, this.enter([...path, name], target, scope));
    }
    return scope;
  }

  private insideItself(scope: Scope, dir: string): boolean {
    for (let s: Scope | null = scope; s; s = s.parent) if (s.dir === dir) return true;
    return false;
  }

  scopesOf(dir: string): Scope[] {
    return this.scopes.filter((scope) => scope.dir === dir);
  }

  child(scope: Scope, name: string): Scope {
    const call = this.dir(scope.dir).calls.get(name);
    if (!call) throw new Refused('drift', `${label([...scope.path, name])} is in state but not in ${scope.dir}`);
    const child = scope.children.get(name);
    if (child) return child;
    throw new Refused('remote-module', `module.${name} at ${at(call.file, call.node)} does not use a local source`);
  }

  parse(path: string): HclFile {
    let result = this.parsed.get(path);
    if (!result) {
      try {
        result = parseHcl(path, this.files.get(path) ?? '');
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
      result = attempt(() => this.readDir(dir));
      this.dirs.set(dir, result);
    }
    if (result instanceof Refused) throw result;
    return result;
  }

  private readDir(dir: string): ModuleDir {
    const paths = this.pathsByDir.get(dir) ?? [];
    const unread = paths.find((path) => UNREAD.test(posix.basename(path)));
    if (unread) throw new Refused('untraceable-expression', `${unread} can change this configuration and is not read`);
    const files = paths.filter((path) => path.endsWith('.tf')).map((path) => this.parse(path));
    if (files.length === 0) throw new Refused('untraceable-expression', `No Terraform files in ${dir}`);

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

  /** Follows an attribute of a resource to the literal behind it. */
  resolve({ scope, file, resource, nested }: Place, attribute: Attribute): Literal {
    const [type = '', name = ''] = resource.labels;
    let step: Setting = {
      value: attribute.value,
      file,
      scope,
      holder: { kind: 'attribute', dir: scope.dir, type, name, nested, attribute: attribute.name },
      hop: hop(file, attribute, scope, [type, name, ...(nested ? [nested] : []), attribute.name].join('.')),
    };
    const hops = [step.hop];
    const seen = new Set<Expression>();
    let nullMeansDefault = false;
    for (;;) {
      const { value } = step;
      if (value.kind === 'null' && nullMeansDefault) {
        throw new Refused('untraceable-expression', `null at ${at(step.file, value)} selects a non-nullable default`);
      }
      if (value.kind === 'string' || value.kind === 'number' || value.kind === 'null') {
        return { value, file: step.file, holder: step.holder, hops };
      }
      const target = value.kind === 'reference' ? plainName(value) : null;
      if (!target) {
        const text = step.file.text.slice(value.range.start, value.range.end).replace(/\s+/g, ' ');
        const shown = text.length > 80 ? `${text.slice(0, 77)}...` : text;
        throw new Refused('untraceable-expression', `Cannot follow \`${shown}\` at ${at(step.file, value)}`);
      }
      if (seen.has(value)) throw new Refused('untraceable-expression', `Circular value at ${at(step.file, value)}`);
      seen.add(value);
      if (target.kind === 'var') {
        const declared = this.dir(step.scope.dir).variables.get(target.name);
        nullMeansDefault ||= declared !== undefined && attributeOf(declared.node, 'nullable') !== undefined;
      }
      step = this.setting(step.scope, target.kind, target.name);
      hops.push(step.hop);
    }
  }

  /** What gives a variable or local its value in one scope. */
  setting(scope: Scope, kind: Named, name: string): Setting {
    const module = this.dir(scope.dir);
    if (kind === 'local') {
      const local = module.locals.get(name);
      if (!local) throw new Refused('untraceable-expression', `local.${name} is not defined in ${scope.dir}`);
      return {
        value: local.node.value,
        file: local.file,
        scope,
        holder: { kind: 'local', dir: scope.dir, name },
        hop: hop(local.file, local.node, scope, `local.${name}`),
      };
    }

    const variable = module.variables.get(name);
    if (!variable) throw new Refused('untraceable-expression', `var.${name} is not declared in ${scope.dir}`);
    if (scope.parent) {
      const callName = scope.path.at(-1) ?? '';
      const call = this.dir(scope.parent.dir).calls.get(callName);
      const argument = call && attributeOf(call.node, name);
      if (call && argument) {
        return {
          value: argument.value,
          file: call.file,
          scope: scope.parent,
          holder: { kind: 'argument', dir: scope.parent.dir, call: callName, name },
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
          holder: { kind: 'tfvars', dir: scope.dir, name },
          hop: hop(assigned.file, assigned.node, scope, `var.${name}`),
        };
      }
    }
    const fallback = attributeOf(variable.node, 'default');
    if (!fallback) {
      throw new Refused(
        'untraceable-expression',
        `var.${name} at ${at(variable.file, variable.node)} has no value in the configuration`,
      );
    }
    return {
      value: fallback.value,
      file: variable.file,
      scope,
      holder: { kind: 'default', dir: scope.dir, name },
      hop: hop(variable.file, fallback, scope, `var.${name} default`),
    };
  }

  /** The last assignment wins, in Terraform's load order. */
  private tfvars(name: string): Located<Attribute> | null {
    const here = this.pathsByDir.get(this.root.dir) ?? [];
    const named = (pattern: RegExp) => here.filter((path) => pattern.test(posix.basename(path)));
    const configured = this.varFiles.map((path) => {
      const candidates = [posix.normalize(path), posix.join(this.root.dir, path)];
      const found = candidates.find((candidate) => this.files.has(candidate));
      if (found === undefined) throw new Refused('untraceable-expression', `Var file ${path} was not found`);
      return found;
    });
    const ordered = [
      ...named(/^terraform\.tfvars$/),
      ...named(/^terraform\.tfvars\.json$/),
      ...named(/\.auto\.tfvars(\.json)?$/),
      ...configured,
    ];
    let winner: Located<Attribute> | null = null;
    for (const path of ordered) {
      if (path.endsWith('.json')) {
        if ((this.files.get(path) ?? '').includes(JSON.stringify(name))) {
          throw new Refused('untraceable-expression', `var.${name} may be set in ${path}, which is not read`);
        }
        continue;
      }
      const file = this.parse(path);
      rejectRepeatedAttributes(file, file.body);
      const node = file.body.attributes.find((attribute) => attribute.name === name);
      if (node) winner = { file, node };
    }
    return winner;
  }

  /** Every resource block, in every scope, whose attribute takes its value from `holder`. */
  consumers(holder: Holder): Consumer[] {
    this.rejectOutsideCallers(holder);
    const found: Consumer[] = [];
    const queue: { scope: Scope; kind: Named; name: string }[] = [];
    for (const scope of holder.kind === 'tfvars' ? [this.root] : this.scopesOf(holder.dir)) {
      if (holder.kind === 'attribute') found.push({ ...holder, scope });
      else if (holder.kind === 'argument') {
        queue.push({ scope: this.child(scope, holder.call), kind: 'var', name: holder.name });
      } else if (holder.kind !== 'default') {
        queue.push({ scope, kind: holder.kind === 'local' ? 'local' : 'var', name: holder.name });
      } else if (this.setting(scope, 'var', holder.name).holder.kind === 'default') {
        queue.push({ scope, kind: 'var', name: holder.name });
      }
    }

    const seen = new Set<string>();
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { scope, kind, name } = next;
      const key = JSON.stringify([scope.path, kind, name]);
      if (seen.has(key)) continue;
      seen.add(key);
      for (const file of this.dir(scope.dir).files) {
        for (const { attribute, blocks } of attributesIn(file.body)) {
          if (!attribute.value.references.some((r) => r.path[0] === kind && r.path[1] === name)) continue;
          const [block, inner] = blocks;
          const nested = inner?.type ?? null;
          const deep = blocks.length > 2 || (nested !== null && (nested !== ROOT_BLOCK || !isInstance(block)));
          const lost = () =>
            new Refused(
              'shared-source',
              `${kind}.${name} is also used at ${at(file, attribute)}, which is not tracked`,
            );
          if (!block || deep || !plainName(attribute.value)) throw lost();
          const [first = '', second = ''] = block.labels;
          if (block.type === 'locals') {
            queue.push({ scope, kind: 'local', name: attribute.name });
          } else if (block.type === 'module' && !MODULE_META.has(attribute.name) && scope.children.has(first)) {
            queue.push({ scope: this.child(scope, first), kind: 'var', name: attribute.name });
          } else if (block.type === 'resource' && EDITABLE.has(first)) {
            found.push({ scope, type: first, name: second, nested, attribute: attribute.name });
          } else {
            throw lost();
          }
        }
      }
    }
    for (const consumer of found) this.rejectReaders(consumer);
    return found;
  }

  /** `other = aws_instance.web.instance_type` or `replace_triggered_by` would react to the edit too. */
  private rejectReaders({ scope, type, name, nested, attribute }: Consumer): void {
    const changed = nested ?? attribute;
    for (const file of this.dir(scope.dir).files) {
      for (const { attribute, blocks } of attributesIn(file.body)) {
        if (attribute.name === 'depends_on' || ADDRESS_ONLY.has(blocks[0]?.type ?? '')) continue;
        for (const reference of attribute.value.references) {
          if (reference.path[0] !== type || reference.path[1] !== name) continue;
          const read = readAttribute(file.text.slice(reference.range.start, reference.range.end));
          // An opaque expression around the whole object, such as a `for`, may pick any attribute from it.
          const text = file.text.slice(attribute.value.range.start, attribute.value.range.end);
          const whole = read === null && (attribute.value.kind !== 'opaque' || text.includes(changed));
          if (read === changed || whole) {
            throw new Refused(
              'shared-source',
              `${type}.${name}.${changed} is also read at ${at(file, attribute)}, which is not tracked`,
            );
          }
        }
      }
    }
  }

  /** Another root in the repository may call the module we are about to edit, and we know nothing about it. */
  private rejectOutsideCallers(holder: Holder): void {
    if (holder.kind === 'tfvars') return;
    for (const [dir, paths] of this.pathsByDir) {
      if (dir === holder.dir || dir.split('/').includes('.terraform')) continue;
      const module = attempt(() => this.dir(dir));
      if (!(module instanceof Refused) && this.scopesOf(dir).length > 0) continue;
      const sources =
        module instanceof Refused
          ? paths.flatMap((path) =>
              [...(this.files.get(path) ?? '').matchAll(/\bsource"?\s*[=:]\s*"(\.\.?\/[^"]*)"/g)].map((match) =>
                cleanDir(posix.join(dir, match[1] ?? '')),
              ),
            )
          : [...module.calls.values()].map((call) => localSource(call.node, dir));
      if (sources.includes(holder.dir)) {
        throw new Refused('shared-source', `${holder.dir} is also used by ${dir}, which is not tracked`);
      }
    }
  }
}

interface Consumer {
  scope: Scope;
  type: string;
  name: string;
  nested: string | null;
  attribute: string;
}

// ---------------------------------------------------------------- planning

interface Insertion {
  file: string;
  /** Start of the attribute the new lines follow. */
  after: number;
  attributes: { name: string; value: string }[];
}

interface Draft {
  recommendation: Recommendation;
  edits: SourceEdit[];
  insertions: Insertion[];
  hops: TraceHop[];
  /** Everything that changes with these edits, including the resource itself. */
  affected: ManagedResource[];
}

class Planner {
  private readonly resources = new Map<string, ManagedResource>();
  private readonly recommendations: Map<string, Recommendation>;

  constructor(
    private readonly config: Config,
    input: PlanInput,
  ) {
    for (const r of [...input.resources, ...input.recommendations.map((x) => x.resource)]) {
      this.resources.set(keyOf(r), r);
    }
    this.recommendations = new Map(input.recommendations.map((r) => [keyOf(r.resource), r]));
  }

  draft(recommendation: Recommendation): Draft {
    const { resource, changes } = recommendation;
    const place = findPlace(this.config, resource);
    const { scope, file, node: block, nested } = place;
    rejectIgnored(
      place,
      changes.map((change) => change.attribute),
    );

    const draft: Draft = { recommendation, edits: [], insertions: [], hops: [], affected: [] };
    const missing: AttributeChange[] = [];
    let anchor: Attribute | null = null;
    for (const change of changes) {
      const name = sourceName(resource, change.attribute);
      const attribute = attributeOf(block, name);
      if (!attribute) {
        if (change.from === null) missing.push(change);
        else {
          throw new Refused(
            'untraceable-expression',
            `${name} is not set in the ${nested ?? 'resource'} block at ${at(file, block)}`,
          );
        }
        continue;
      }
      const literal = this.config.resolve(place, attribute);
      draft.hops.push(...literal.hops);
      if (change.from !== null && !anchor && literal.holder.kind === 'attribute') anchor = attribute;
      if (!needsEdit(resource, change, literal)) continue;
      const { start, end } = literal.value.range;
      draft.edits.push({ file: literal.file.path, start, end, replacement: render(change.to, literal.value.kind) });
      this.follow(draft, literal.holder, change);
    }

    if (missing.length > 0) {
      const added = missing.map((change) => ({ change, name: sourceName(resource, change.attribute) }));
      const names = added.map(({ name }) => name).join(' and ');
      if (!anchor) {
        throw new Refused(
          'untraceable-expression',
          `${names} would have to be added at ${at(file, block)}, but the value it belongs with is set elsewhere`,
        );
      }
      const attributes = added.map(({ change, name }) => ({ name, value: render(change.to, 'null') }));
      this.insert(draft, file, anchor, attributes);
      for (const { change, name: attribute } of added) {
        const { type, name } = resource;
        this.follow(draft, { kind: 'attribute', dir: scope.dir, type, name, nested, attribute }, change);
      }
    }
    if (draft.edits.length === 0)
      throw new Refused('drift', `The source at ${at(file, block)} already has this change`);
    return draft;
  }

  private insert(draft: Draft, file: HclFile, anchor: Attribute, attributes: Insertion['attributes']): void {
    const { text } = file;
    const lineStart = text.lastIndexOf('\n', anchor.nameRange.start - 1) + 1;
    const indent = text.slice(lineStart, anchor.nameRange.start);
    if (indent.trim() !== '') {
      throw new Refused('untraceable-expression', `No line of its own for ${anchor.name} at ${at(file, anchor)}`);
    }
    const newline = text.indexOf('\n', anchor.range.end);
    const crlf = newline > 0 && text[newline - 1] === '\r';
    const end = newline < 0 ? text.length : crlf ? newline - 1 : newline;
    // Line up with the anchor's equals sign, as terraform fmt would when the name is short enough.
    const column = (/^[ \t]*(?==)/.exec(text.slice(anchor.nameRange.end))?.[0].length ?? 1) - 1;
    const width = anchor.name.length + Math.max(column, 0);
    const lines = attributes.map(
      ({ name, value }) => `${crlf ? '\r\n' : '\n'}${indent}${name.padEnd(width)} = ${value}`,
    );
    draft.edits.push({ file: file.path, start: end, end, replacement: lines.join('') });
    draft.insertions.push({ file: file.path, after: anchor.nameRange.start, attributes });
  }

  /** Requires everything fed by `holder` to want the same change, and records it as affected. */
  private follow(draft: Draft, holder: Holder, change: AttributeChange): void {
    const disagree: string[] = [];
    for (const { scope, type, name, nested, attribute } of this.config.consumers(holder)) {
      const described = [...this.resources.values()].filter(
        (r) => r.type === type && r.name === name && samePath(r.modulePath, scope.path),
      );
      const instances = described.filter((r) => nestedBlock(r) === nested);
      // State can list an instance without saying which volume is its root. The edit would change that one unseen.
      if (instances.length === 0 || instances.length < described.length - instances.length) {
        throw new Refused(
          'shared-source',
          `${[...scope.path.map((m) => `module.${m}`), type, name, ...(nested ? [nested] : [])].join('.')} uses the same value but is not in state`,
        );
      }
      for (const instance of instances) {
        const wanted = this.recommendations
          .get(keyOf(instance))
          ?.changes.find((candidate) => sourceName(instance, candidate.attribute) === attribute);
        if (wanted && sameValue(wanted.to, change.to)) draft.affected.push(instance);
        else disagree.push(instance.address);
      }
    }
    if (disagree.length > 0) {
      throw new Refused(
        'shared-source',
        `${change.attribute} comes from a value shared with ${list(disagree)}, which should not change to ${change.to}`,
      );
    }
  }
}

function findPlace(config: Config, resource: ManagedResource): Place {
  let scope = config.root;
  for (const name of resource.modulePath) scope = config.child(scope, name);
  const found = config.dir(scope.dir).resources.get(`${resource.type}.${resource.name}`);
  if (!found) throw new Refused('drift', `${resource.address} is in state but not in ${scope.dir}`);
  const nested = nestedBlock(resource);
  if (nested === null) return { ...found, scope, resource: found.node, nested };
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
  return { scope, file, node: block, resource: node, nested };
}

function rejectIgnored({ file, resource, nested }: Place, attributes: string[]): void {
  const changed = nested === null ? attributes : [nested];
  for (const lifecycle of resource.body.blocks.filter((b) => b.type === 'lifecycle')) {
    const ignored = attributeOf(lifecycle, 'ignore_changes');
    if (!ignored) continue;
    const items = ignored.value.kind === 'tuple' ? ignored.value.items : [ignored.value];
    const names = items.map(({ range }) => /^"?([\w-]+|\*)/.exec(file.text.slice(range.start, range.end))?.[1] ?? '*');
    const hit = names.find((name) => name === 'all' || name === '*' || changed.includes(name));
    if (hit !== undefined) {
      throw new Refused('ignored-by-lifecycle', `Terraform ignores changes to ${hit} at ${at(file, ignored)}`);
    }
  }
}

function needsEdit(resource: ManagedResource, change: AttributeChange, literal: Literal): boolean {
  const source = literal.value.kind === 'null' ? null : literal.value.value;
  const state = resource.attributes[change.attribute];
  const matchesState = state === undefined || state === null || sameValue(source, state);
  if (change.from === null) {
    if (source === null) return true;
    if (sameValue(source, change.to)) return false;
    if (state !== undefined && state !== null && matchesState) return true;
  } else if (sameValue(source, change.from) && matchesState) {
    return true;
  }
  throw new Refused(
    'drift',
    `${change.attribute} is ${source} at ${at(literal.file, literal.value)} but ${state ?? change.from ?? 'unset'} in state`,
  );
}

/** Drafts that share an edit or a resource belong in one pull request. */
function groupDrafts(drafts: Draft[]): Draft[][] {
  const groups: { ids: Set<string>; drafts: Draft[] }[] = [];
  for (const draft of drafts) {
    const merged = {
      ids: new Set([
        ...[draft.recommendation.resource, ...draft.affected].map(keyOf),
        ...draft.edits.map((edit) => placeOf(edit)),
      ]),
      drafts: [draft],
    };
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i]!;
      if (![...merged.ids].some((id) => group.ids.has(id))) continue;
      for (const id of group.ids) merged.ids.add(id);
      merged.drafts.unshift(...group.drafts);
      groups.splice(i, 1);
    }
    groups.push(merged);
  }
  return groups.map((group) => group.drafts);
}

function combine(config: Config, input: PlanInput, group: Draft[]): PlannedEdit {
  const edits = new Map<string, SourceEdit>();
  const insertions = new Map<string, Insertion>();
  const trail = new Map<string, TraceHop>();
  for (const draft of group) {
    for (const edit of draft.edits) {
      const other = edits.get(placeOf(edit));
      if (other && other.replacement !== edit.replacement) {
        const file = config.parse(edit.file);
        throw new Refused('shared-source', `Resources need different values at ${at(file, { range: edit })}`);
      }
      edits.set(placeOf(edit), edit);
    }
    for (const insertion of draft.insertions) insertions.set(`${insertion.file}:${insertion.after}`, insertion);
    for (const step of draft.hops) trail.set(JSON.stringify(step), step);
  }
  const plan: PlannedEdit = {
    edits: [...edits.values()].sort((a, b) => compare(a.file, b.file) || a.start - b.start),
    trail: [...trail.values()],
    affected: [...new Set(group.flatMap((draft) => draft.affected.map((r) => r.address)))].sort(compare),
  };
  verify(config, input, group, plan.edits, [...insertions.values()]);
  return plan;
}

/** Reads the edited files from scratch: each target must be reached, and nothing else may have changed. */
function verify(config: Config, input: PlanInput, group: Draft[], edits: SourceEdit[], insertions: Insertion[]): void {
  const changed = applyEdits(input.files, edits);
  const next = new Config(new Map([...input.files, ...changed]), input.rootDir, input.varFiles);
  const fail = (what: string) => new Refused('untraceable-expression', `The edit could not be verified: ${what}`);

  for (const { recommendation } of group) {
    const { resource } = recommendation;
    const place = findPlace(next, resource);
    for (const change of recommendation.changes) {
      const attribute = attributeOf(place.node, sourceName(resource, change.attribute));
      const literal = attribute && next.resolve(place, attribute);
      if (!literal || literal.value.kind === 'null' || !sameValue(literal.value.value, change.to)) {
        throw fail(`${resource.address} does not end up with ${change.attribute} = ${change.to}`);
      }
    }
  }
  for (const path of changed.keys()) {
    const expected = outline(config.parse(path), edits, insertions);
    const actual = outline(next.parse(path), [], []);
    if (expected.length !== actual.length || expected.some((line, i) => line !== actual[i])) {
      throw fail(`something else in ${path} would change`);
    }
  }
}

/** The structure of a file as a flat list, with planned edits applied to the values they touch. */
function outline(file: HclFile, edits: SourceEdit[], insertions: Insertion[]): string[] {
  const lines: string[] = [];
  const visit = (body: Body) => {
    for (const { name, nameRange, value } of body.attributes) {
      const edit = edits.find(
        (e) => e.file === file.path && e.start === value.range.start && e.end === value.range.end,
      );
      lines.push(`${name} = ${edit?.replacement ?? file.text.slice(value.range.start, value.range.end)}`);
      const added = insertions.find((i) => i.file === file.path && i.after === nameRange.start);
      for (const attribute of added?.attributes ?? []) lines.push(`${attribute.name} = ${attribute.value}`);
    }
    for (const block of body.blocks) {
      lines.push(`${JSON.stringify([block.type, ...block.labels])} {`);
      visit(block.body);
      lines.push('}');
    }
  };
  visit(file.body);
  return lines;
}

// ---------------------------------------------------------------- helpers

function plainName(value: Expression): { kind: Named; name: string } | null {
  if (value.kind !== 'reference' || !value.reference.complete) return null;
  const [kind, name, ...rest] = value.reference.path;
  if ((kind !== 'var' && kind !== 'local') || name === undefined || rest.length > 0) return null;
  return { kind, name };
}

function isInstance(block: Block | undefined): boolean {
  return block?.type === 'resource' && block.labels[0] === 'aws_instance';
}

/** The attribute a resource reference reads: `aws_instance.web[0].id` -> `id`. Null for the whole object. */
function readAttribute(reference: string): string | null {
  let flat = reference.replace(/\s+/g, '');
  for (let before = ''; before !== flat; ) {
    before = flat;
    flat = flat.replace(/\[[^[\]]*\]/g, '');
  }
  return flat.split('.').filter((part) => !/^(\*|\d+)$/.test(part))[2] ?? null;
}

function* attributesIn(body: Body, blocks: Block[] = []): Generator<{ attribute: Attribute; blocks: Block[] }> {
  for (const attribute of body.attributes) yield { attribute, blocks };
  for (const block of body.blocks) yield* attributesIn(block.body, [...blocks, block]);
}

function rejectRepeatedAttributes(file: HclFile, body: Body): void {
  const names = new Set<string>();
  for (const attribute of body.attributes) {
    if (names.has(attribute.name)) {
      throw new Refused('untraceable-expression', `${attribute.name} is set twice, again at ${at(file, attribute)}`);
    }
    names.add(attribute.name);
  }
  for (const block of body.blocks) rejectRepeatedAttributes(file, block.body);
}

function attributeOf(block: Block, name: string): Attribute | undefined {
  return block.body.attributes.find((attribute) => attribute.name === name);
}

function localSource(call: Block, dir: string): string | null {
  const source = attributeOf(call, 'source')?.value;
  if (source?.kind !== 'string' || !/^\.\.?\//.test(source.value)) return null;
  return cleanDir(posix.join(dir, source.value));
}

function cleanDir(dir: string): string {
  return posix.normalize(dir || '.').replace(/(?<=.)\/$/, '');
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const [x, y] = [toNumber(a), toNumber(b)];
  return x !== null && x === y;
}

/** Terraform converts between numbers and their decimal strings. Anything looser would hide drift. */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : null;
}

/** Keeps the author's choice between `3000` and `"3000"`. */
function render(value: string | number, replacing: 'string' | 'number' | 'null'): string {
  if (replacing !== 'string' && typeof value === 'number') return String(value);
  if (replacing === 'number' && toNumber(value) !== null) return String(value);
  return JSON.stringify(String(value)).replace(/([$%])\{/g, '$1$1{');
}

function hop(file: HclFile, node: Attribute, scope: Scope, what: string): TraceHop {
  const where = scope.path.length > 0 ? `${label(scope.path)} → ` : '';
  return { file: file.path, line: lineOf(file, node.range.start), description: where + what };
}

function label(path: string[]): string {
  return path.map((name) => `module.${name}`).join('.');
}

function at(file: HclFile, node: { range: { start: number } } | { range: SourceEdit }): string {
  return `${file.path}:${lineOf(file, node.range.start)}`;
}

function lineOf(file: HclFile, offset: number): number {
  return file.text.slice(0, offset).split('\n').length;
}

function keyOf(resource: ManagedResource): string {
  return JSON.stringify([resource.address, resource.region, resource.id]);
}

function placeOf(edit: SourceEdit): string {
  return `${edit.file}:${edit.start}:${edit.end}`;
}

function samePath(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

function list(addresses: string[]): string {
  const unique = [...new Set(addresses)].sort(compare);
  const shown = unique.slice(0, 5).join(', ');
  return unique.length > 5 ? `${shown} and ${unique.length - 5} more` : shown;
}

/** Code-unit order, so output does not depend on the machine's locale. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
