import type { ManagedResource } from '../core/types.js';

export function label(path: string[]): string {
  return path.map((name) => `module.${name}`).join('.');
}

/** A block in source, which has no instance keys: `module.api.aws_instance.web`. */
export function blockName(modulePath: string[], type: string, name: string, nested: string | null): string {
  return [...modulePath.map((module) => `module.${module}`), type, name, ...(nested ? [nested] : [])].join('.');
}

export function keyOf(resource: ManagedResource): string {
  return JSON.stringify([resource.address, resource.region, resource.id]);
}

export function samePath(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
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
