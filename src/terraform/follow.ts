import { attempt, Refused } from '../core/refused.js';
import type { TraceHop } from '../core/types.js';
import type { Attribute, Block, Expression, Reference } from '../hcl/ast.js';
import { type InstanceKeys, indexSuffix } from './addresses.js';
import { type Configuration, type Holder, hop, type Place, type Scope, type Setting } from './configuration.js';
import { entryOf, keysIn, readOf } from './lookups.js';
import { at, attributeOf, type Located, lineOf, unwrap } from './syntax.js';

/** Where following a value ended. */
export interface End extends Setting {
  /** What was still to be looked up in the value. */
  path: string[];
  hops: TraceHop[];
  /** Null on the way through a variable that is not nullable gives that variable its default. */
  nullMeansDefault: boolean;
  /** Whether a type on the way has `optional()`, which adds attributes and replaces nulls inside a value. */
  optional: boolean;
}

export interface Literal extends End {
  value: Expression & { kind: 'string' | 'number' | 'null' };
}

/** Follows an attribute of a resource to the literal behind it. */
export function resolve(
  config: Configuration,
  { scope, file, resource, nested, keys }: Place,
  attribute: Attribute,
): Literal {
  const [type = '', name = ''] = resource.labels;
  const { value, ...end } = follow(
    config,
    {
      value: attribute.value,
      file,
      scope,
      block: resource,
      holder: {
        kind: 'attribute',
        file: file.path,
        dir: scope.dir,
        type,
        name,
        nested,
        attribute: attribute.name,
        path: [],
      },
      hop: hop(file, attribute, scope, [type, name, ...(nested ? [nested] : []), attribute.name].join('.')),
    },
    keys,
  );
  const isLiteral = value.kind === 'string' || value.kind === 'number' || value.kind === 'null';
  if (!isLiteral || end.path.length > 0) {
    const text = end.file.text.slice(value.range.start, value.range.end).replace(/\s+/g, ' ');
    const shown = text.length > 80 ? `${text.slice(0, 77)}...` : text;
    throw new Refused('untraceable-expression', `Cannot follow \`${shown}\` at ${at(end.file, value)}`);
  }
  if (value.kind === 'null' && end.nullMeansDefault) {
    throw new Refused('untraceable-expression', `null at ${at(end.file, value)} may select a default`);
  }
  return { ...end, value };
}

/**
 * Goes from name to name, and into object literals, until there is nothing more to follow. `keys` are those of the
 * instance that asks. They stay the same all the way, because a value can only come from the modules around it.
 */
export function follow(config: Configuration, start: Setting, keys: InstanceKeys): End {
  let step = start;
  let path: string[] = [];
  const hops = [step.hop];
  const seen = new Set<Expression>();
  let [nullMeansDefault, optional] = [false, false];
  for (;;) {
    const value = unwrap(step.value);
    const [key, ...rest] = path;
    if (value.kind === 'object' && key !== undefined) {
      step = entrySetting(step, value, key);
      hops[hops.length - 1] = step.hop;
      path = rest;
      continue;
    }
    const read = value.kind === 'reference' ? lookup(config, step, value.reference, keys) : null;
    if (!read) return { ...step, value, path, hops, nullMeansDefault, optional };
    if (seen.has(value)) throw new Refused('untraceable-expression', `Circular value at ${at(step.file, value)}`);
    seen.add(value);
    path = [...read.path, ...path];
    if (read.variable !== null) {
      const canAdd = hasOptional(config, step.scope, read.variable);
      optional ||= canAdd;
      nullMeansDefault ||= path.length > 0 ? canAdd : !config.isNullable(step.scope, read.variable);
    }
    step = read.setting;
    hops.push(step.hop);
  }
}

/** Where a reference leads, and the path to take from there. Null if that is not certain. */
function lookup(config: Configuration, { scope, file, block }: Setting, reference: Reference, keys: InstanceKeys) {
  const read = readOf(reference);
  const own = block && keys[scope.path.length];
  const path = read?.steps.map((step) => (step === 'each.key' ? own : typeof step === 'object' ? step.key : null));
  if (block && typeof own === 'string' && (read?.kind === 'each' || read?.steps.includes('each.key'))) {
    if (eachKeys(config, scope, { file, node: block }, keys)?.includes(own) === false) {
      const where = at(file, attributeOf(block, 'for_each')!);
      throw new Refused('drift', `${JSON.stringify(own)} is in state, but not in the for_each at ${where}`);
    }
  }
  if (!read || !path?.every((key) => typeof key === 'string')) return null;
  if (read.kind !== 'each') {
    const variable = read.kind === 'var' ? read.name : null;
    return { setting: config.setting(scope, read.kind, read.name), path, variable };
  }
  const setting = block && forEach(scope, { file, node: block });
  if (!setting || read.name !== 'value' || typeof own !== 'string') return null;
  return { setting, path: [own, ...path], variable: null };
}

/** The keys of a repeated block, or null if the source does not list them. */
export function eachKeys(
  config: Configuration,
  scope: Scope,
  block: Located<Block>,
  keys: InstanceKeys,
): string[] | null {
  const setting = forEach(scope, block);
  const end = setting && attempt(() => follow(config, setting, keys));
  if (!end || end instanceof Refused || end.optional || end.path.length > 0) return null;
  const found = end.value.kind === 'object' ? keysIn(end.value) : itemsOf(end.value);
  return found?.every((key) => key !== null) ? found : null;
}

/** The strings in `toset(["a", "b"])`. Null for an item that is something else. */
function itemsOf(value: Expression): (string | null)[] | null {
  const call = value.kind === 'opaque' ? value.call : undefined;
  const list = call?.name === 'toset' ? call.args[0] : undefined;
  if (list?.kind !== 'tuple') return null;
  return list.items.map(unwrap).map((item) => (item.kind === 'string' ? item.value : null));
}

function hasOptional({ modules }: Configuration, scope: Scope, variable: string): boolean {
  const declared = modules.dir(scope.dir).variables.get(variable);
  const type = declared && attributeOf(declared.node, 'type')?.value.range;
  return type !== undefined && /\boptional\b/.test(declared!.file.text.slice(type.start, type.end));
}

/** The `for_each` of a resource or module call, as a value that `each.value` is looked up in. */
function forEach(scope: Scope, { file, node: block }: Located<Block>): Setting | null {
  const attribute = attributeOf(block, 'for_each');
  if (!attribute) return null;
  const [first = '', second = ''] = block.labels;
  const place = { file: file.path, dir: scope.dir, path: [] };
  const [holder, what]: [Holder, string] =
    block.type === 'module'
      ? [{ ...place, kind: 'argument', call: first, name: 'for_each' }, `module.${first}`]
      : [
          { ...place, kind: 'attribute', type: first, name: second, nested: null, attribute: 'for_each' },
          `${first}.${second}`,
        ];
  // Terraform does not allow `each` in here.
  return {
    value: attribute.value,
    file,
    scope,
    block: null,
    holder,
    hop: hop(file, attribute, scope, `${what}.for_each`),
  };
}

function entrySetting(outer: Setting, object: Expression & { kind: 'object' }, key: string): Setting {
  const { file, holder } = outer;
  const value = entryOf(file, object, key);
  const description = outer.hop.description + indexSuffix(key);
  return {
    ...outer,
    value,
    holder: { ...holder, path: [...holder.path, key] },
    hop: { file: file.path, line: lineOf(file, value.range.start), description },
  };
}
