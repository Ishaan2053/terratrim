import { Refused } from '../core/refused.js';
import type { Expression, HclFile, Reference } from '../hcl/ast.js';
import { at, type Named, unwrap } from './syntax.js';

/** One step into a value. An index that is neither a string nor `each.key` is `computed`. */
export type Step = { key: string } | 'each.key' | 'computed' | 'splat';

/** What a reference reads: `local.sizes[each.key].type` is `sizes` with two steps. */
export interface Read {
  kind: Named | 'each';
  name: string;
  steps: Step[];
}

export function readOf(reference: Reference): Read | null {
  const [kind, name] = reference.path;
  if ((kind !== 'var' && kind !== 'local' && kind !== 'each') || name === undefined) return null;
  return { kind, name, steps: reference.steps.slice(2).map(stepOf) };
}

function stepOf(step: string | Expression | null): Step {
  if (step === null) return 'splat';
  if (typeof step === 'string') return { key: step.normalize() };
  const index = unwrap(step);
  if (index.kind === 'string') return { key: index.value };
  const isEachKey =
    index.kind === 'reference' && index.reference.complete && index.reference.path.join('.') === 'each.key';
  return isEachKey ? 'each.key' : 'computed';
}

/** The keys of an object literal, as Terraform compares them. Null for one that has to be evaluated. */
export function keysIn({ entries }: Expression & { kind: 'object' }): (string | null)[] {
  return entries.map(({ key }) => key?.normalize() ?? null);
}

export function entryOf(file: HclFile, object: Expression & { kind: 'object' }, key: string): Expression {
  const keys = keysIn(object);
  const index = keys.indexOf(key);
  const problem = keys.includes(null)
    ? 'has a computed key'
    : index < 0
      ? `has no ${JSON.stringify(key)}`
      : keys.lastIndexOf(key) !== index
        ? `has ${JSON.stringify(key)} twice`
        : null;
  if (problem !== null) throw new Refused('untraceable-expression', `The map at ${at(file, object)} ${problem}`);
  return object.entries[index]!.value;
}

/**
 * The references whose values `written` holds unchanged, each with the path to its place: `{ a = { b = var.x } }` has
 * `var.x` at `['a', 'b']`. All other references in it are used in some other way.
 */
export function heldIn(written: Expression): Map<Reference, string[]> {
  const held = new Map<Reference, string[]>();
  const visit = (expression: Expression, path: string[]) => {
    const value = unwrap(expression);
    if (value.kind === 'reference') held.set(value.reference, path);
    if (value.kind !== 'object') return;
    for (const [i, key] of keysIn(value).entries()) if (key !== null) visit(value.entries[i]!.value, [...path, key]);
  };
  visit(written, []);
  return held;
}
