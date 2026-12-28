import { attempt, Refused } from '../core/refused.js';
import type { Attribute, Block, HclFile, Reference } from '../hcl/ast.js';
import type { InstanceKeys } from './addresses.js';
import type { Configuration, Holder, Scope } from './configuration.js';
import { eachKeys, follow } from './follow.js';
import { heldIn, readOf } from './lookups.js';
import { rejectOutsideUse } from './outside-callers.js';
import { rejectReaders } from './readers.js';
import { ROOT_BLOCK } from './root-volume.js';
import { at, attributeOf, attributesIn, type Located, type Named, nameOf } from './syntax.js';

const EDITABLE = new Set(['aws_instance', 'aws_db_instance', 'aws_ebs_volume']);
const MODULE_META = new Set(['source', 'version', 'count', 'providers', 'depends_on']);

export interface Consumer {
  scope: Scope;
  /** Only the instances with these keys. Undefined stands for any. */
  keys: InstanceKeys;
  type: string;
  name: string;
  nested: string | null;
  attribute: string;
}

/** Where the edited literal is found: at the end of `path`, in the instances of `scope` that `keys` allows. */
interface Value {
  scope: Scope;
  keys: InstanceKeys;
  path: string[];
}

/** A name that stands for a value which holds the edited literal. */
type Carrier = Value &
  ({ kind: Named; name: string; within: null } | { kind: 'each'; name: 'value'; within: Located<Block> });

/** With the names of the carriers that led to it. */
type Queued = Carrier & { via?: readonly string[] };

/** Every resource block, in every scope, whose attribute takes its value from `holder`. */
export function consumersOf(config: Configuration, holder: Holder): Consumer[] {
  rejectOutsideUse(config, holder);
  const found: Consumer[] = [];
  const queue: Queued[] = [];
  const { path } = holder;
  for (const scope of holder.kind === 'tfvars' ? [config.root] : config.scopesOf(holder.dir)) {
    const value = { scope, keys: [], path };
    const { resources, calls } = config.modules.dir(scope.dir);
    if (holder.kind === 'attribute' && holder.attribute !== 'for_each') {
      const { type, name, nested, attribute } = holder;
      found.push({ scope, keys: [], type, name, nested, attribute });
    } else if (holder.kind === 'attribute') {
      const block = resources.get(`${holder.type}.${holder.name}`);
      if (block) queue.push(...eachOf(value, block));
    } else if (holder.kind === 'argument') {
      const child = config.child(scope, holder.call);
      if (holder.name === 'for_each') queue.push(...eachOf(value, calls.get(holder.call)!));
      else queue.push({ ...value, scope: child, kind: 'var', name: holder.name, within: null });
    } else if (holder.kind !== 'default' || usesDefault(config, scope, holder.name)) {
      queue.push({ ...value, kind: holder.kind === 'local' ? 'local' : 'var', name: holder.name, within: null });
    }
  }

  const seen = new Set<string>();
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { scope, kind, name, within } = next;
    const block = within && [within.file.path, within.node.range.start];
    const self = JSON.stringify([scope.path, kind, name, block]);
    const key = JSON.stringify([self, next.keys, next.path]);
    if (seen.has(key)) continue;
    seen.add(key);
    const via = [...(next.via ?? []), self];
    for (const { file, attribute, blocks } of attributesNear(config, next)) {
      const uses = attribute.value.references.filter((r) => r.path[0] === kind && r.path[1] === name);
      if (uses.length === 0) continue;
      // Every round would find the value one level deeper.
      if (next.via?.includes(self)) {
        throw new Refused('untraceable-expression', `Circular value at ${at(file, attribute)}`);
      }
      const held = heldIn(attribute.value);
      for (const use of uses) {
        const inside = held.get(use);
        const value = valueAt(config, next, use, { file, blocks, isHeld: inside !== undefined });
        if (value === 'other') continue;
        const target =
          value !== 'unknown' &&
          inside &&
          passOn(config, { ...value, path: [...inside, ...value.path] }, file, attribute, blocks);
        if (!target) {
          throw new Refused(
            'shared-source',
            `${at(file, attribute)}${blocks[0] ? ` (${nameOf(blocks[0])})` : ''} also uses ${kind}.${name}, in a way that cannot be followed`,
          );
        }
        if ('type' in target) found.push(target);
        else queue.push({ ...target, via });
      }
    }
  }
  for (const { scope, type, name, nested, attribute } of found) {
    rejectReaders(config, { scope, type, name, changed: nested ?? attribute });
  }
  return found;
}

function* attributesNear({ modules }: Configuration, { scope, within }: Carrier) {
  if (within) {
    for (const found of attributesIn(within.node.body, [within.node])) yield { file: within.file, ...found };
  } else {
    for (const file of modules.dir(scope.dir).files) {
      for (const found of attributesIn(file.body)) yield { file, ...found };
    }
  }
}

/** What `use` reads of the value: the part with the edited literal, some other part, or something that cannot be told. */
function valueAt(
  config: Configuration,
  { scope, keys, path }: Value,
  use: Reference,
  { file, blocks, isHeld }: { file: HclFile; blocks: Block[]; isHeld: boolean },
): Value | 'other' | 'unknown' {
  const steps = readOf(use)?.steps ?? ['splat'];
  // After a splat, steps and path are no longer in line.
  const splat = steps.indexOf('splat');
  const inLine = splat < 0 ? steps : steps.slice(0, splat);
  if (inLine.some((step, i) => typeof step === 'object' && i < path.length && step.key !== path[i])) return 'other';
  if (splat >= 0 || steps.length > path.length || steps.includes('computed')) return 'unknown';

  const rest = path.slice(steps.length);
  const wanted = new Set(path.slice(0, steps.length).filter((_, i) => steps[i] === 'each.key'));
  if (wanted.size === 0) return { scope, keys, path: rest };
  const [block] = blocks;
  // A loop or a dynamic block can have an iterator that is called `each` too.
  if (!block || !isHeld || !attributeOf(block, 'for_each') || blocks.some(({ type }) => type === 'dynamic')) {
    return 'unknown';
  }
  const [key = ''] = wanted;
  const own = keys[scope.path.length];
  if (wanted.size > 1 || (own ?? key) !== key) return 'other';
  if (eachKeys(config, scope, { file, node: block }, keys)?.includes(key) === false) return 'other';
  return { scope, keys: withOwn(scope, keys, key), path: rest };
}

/** What holds `value` once `attribute` has taken it, or null if that is not tracked. */
function passOn(
  config: Configuration,
  value: Value,
  file: HclFile,
  attribute: Attribute,
  [block, inner, ...deeper]: Block[],
): Carrier | Consumer | null {
  const { scope, keys, path } = value;
  if (!block) return null;
  const [first = '', second = ''] = block.labels;
  if (!inner && attribute.name === 'for_each' && ['resource', 'data', 'module'].includes(block.type)) {
    return eachOf(value, { file, node: block })[0] ?? null;
  }
  const nested = inner?.type ?? null;
  if (deeper.length > 0 || (nested !== null && (nested !== ROOT_BLOCK || !isInstance(block)))) return null;
  if (block.type === 'locals') return { ...value, kind: 'local', name: attribute.name, within: null };
  if (block.type === 'module' && !MODULE_META.has(attribute.name) && scope.children.has(first)) {
    return { ...value, scope: config.child(scope, first), kind: 'var', name: attribute.name, within: null };
  }
  if (block.type !== 'resource' || !EDITABLE.has(first) || path.length > 0) return null;
  return { scope, keys, type: first, name: second, nested, attribute: attribute.name };
}

/** `each.value` in the one instance of a repeated block that gets the literal. Nothing if the value has no keys. */
function eachOf({ scope, keys, path: [own, ...path] }: Value, within: Located<Block>): Carrier[] {
  if (own === undefined) return [];
  return [{ scope, keys: withOwn(scope, keys, own), path, kind: 'each', name: 'value', within }];
}

function withOwn({ path }: Scope, keys: InstanceKeys, own: string): InstanceKeys {
  return [...path.map((_, i) => keys[i]), own];
}

/** Whether a scope uses the default of its variable, which it also does by passing null to one that is not nullable. */
function usesDefault(config: Configuration, scope: Scope, variable: string): boolean {
  const setting = config.setting(scope, 'var', variable);
  if (setting.holder.kind === 'default') return true;
  if (config.isNullable(scope, variable)) return false;
  const passed = attempt(() => follow(config, setting, []));
  if (!(passed instanceof Refused) && !['reference', 'opaque'].includes(passed.value.kind)) {
    if (passed.value.kind !== 'null') return false;
    if (!passed.nullMeansDefault) return true;
  }
  throw new Refused(
    'shared-source',
    `var.${variable} in ${scope.dir} gets its default if ${at(setting.file, setting.value)} is null, which cannot be told`,
  );
}

function isInstance(block: Block | undefined): boolean {
  return block?.type === 'resource' && block.labels[0] === 'aws_instance';
}
