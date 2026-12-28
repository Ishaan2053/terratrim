import type { ManagedResource } from '../core/types.js';
import { HclSyntaxError, parseExpression, type Reference } from '../hcl/index.js';
import { unwrap } from './syntax.js';

/**
 * The `for_each` key of every module call on the way to a block, and at the end that of the block itself. Null where
 * there is none, as with `count`, and undefined where it is not known, which can be any key.
 */
export type InstanceKeys = readonly (string | null | undefined)[];

const HCL_ESCAPES: Record<string, string> = { '\\b': '\\u0008', '\\f': '\\u000c' };

export function label(path: string[]): string {
  return path.map((name) => `module.${name}`).join('.');
}

/** A block in source: `module.api.aws_instance.web`. With `keys`, only some of its instances. */
export function blockName(
  modulePath: string[],
  type: string,
  name: string,
  nested: string | null,
  keys: InstanceKeys = [],
): string {
  const modules = modulePath.map((module, i) => `module.${module}${indexSuffix(keys[i])}`);
  const own = `${name}${indexSuffix(keys[modulePath.length])}`;
  return [...modules, type, own, ...(nested ? [nested] : [])].join('.');
}

export function indexSuffix(key: string | number | null | undefined): string {
  if (key === null || key === undefined) return '';
  if (typeof key === 'number') return `[${key}]`;
  // JSON has two escapes that HCL does not know.
  const quoted = JSON.stringify(key).replace(/\\./g, (pair) => HCL_ESCAPES[pair] ?? pair);
  return `[${quoted.replace(/([$%])\{/g, '$1$1{')}]`;
}

/** Whether both can mean the same instance. */
export function overlap(a: InstanceKeys, b: InstanceKeys): boolean {
  return a.every((key, i) => key === undefined || b[i] === undefined || key === b[i]);
}

/** `module.api["eu"].aws_instance.web[0]` -> `['eu', null]` */
export function instanceKeys({ address, modulePath }: ManagedResource): InstanceKeys {
  const steps = stepsOf(address);
  if (!steps) return [...modulePath, undefined].map(() => undefined);
  let next = 0;
  return [...modulePath, null].map(() => {
    next += 2;
    const index = steps[next];
    if (typeof index !== 'object' || index === null) return null;
    next++;
    const key = unwrap(index);
    return key.kind === 'string' ? key.value : null;
  });
}

function stepsOf(address: string): Reference['steps'] | null {
  try {
    const parsed = parseExpression(address);
    return parsed.kind === 'reference' ? parsed.reference.steps : null;
  } catch (error) {
    if (error instanceof HclSyntaxError) return null;
    throw error;
  }
}

export function keyOf(resource: ManagedResource): string {
  return JSON.stringify([resource.address, resource.region, resource.id]);
}

export function list(addresses: string[]): string {
  const unique = [...new Set(addresses)].sort(compare);
  const shown = unique.slice(0, 5).join(', ');
  return unique.length > 5 ? `${shown} and ${unique.length - 5} more` : shown;
}

/** Code-unit order, so output does not depend on the machine's locale. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
