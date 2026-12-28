import { posix } from 'node:path';
import { attempt, Refused } from '../core/refused.js';
import type { FileSet, ManagedResource, SourceEdit } from '../core/types.js';
import type { Expression } from '../hcl/ast.js';
import { blockName, compare } from './addresses.js';
import { Configuration, type Holder } from './configuration.js';
import { consumersOf } from './consumers.js';
import { keysIn } from './lookups.js';
import { ModuleReader } from './module-reader.js';
import { nestedBlock } from './root-volume.js';
import { attributesIn, cleanDir, unwrap } from './syntax.js';
import type { Source } from './var-files.js';

export interface ConsumerSearch {
  /** Resource blocks, sorted and without instance keys. Compare them with `blockAddress` of the resources you know. */
  addresses: string[];
  /** Why the list may be incomplete. */
  problems: string[];
}

/**
 * Finds the resources in `head` that use the values which `edits` changed in `base`. By now there can be more of them
 * than when the edits were planned, and a revert would change those too. The values are found again by name, so they may
 * have moved. Never refuses or throws because of what `head` holds: a revert must not depend on it.
 */
export function findConsumers(head: Source, base: FileSet, edits: readonly SourceEdit[]): ConsumerSearch {
  const config = new Configuration(head);
  const before = new ModuleReader(base);
  const addresses = new Set<string>();
  const problems = new Set<string>();
  for (const edit of edits) {
    const consumers = attempt(() => {
      const holder = holderAt(before, edit, cleanDir(head.rootDir));
      return holder ? consumersOf(config, holder) : [];
    });
    if (consumers instanceof Refused) problems.add(consumers.message);
    else {
      for (const { scope, type, name, nested } of consumers) addresses.add(blockName(scope.path, type, name, nested));
    }
  }
  return { addresses: [...addresses].sort(compare), problems: [...problems] };
}

/** `module.api["eu"].aws_instance.web[0]` as `findConsumers` writes it: `module.api.aws_instance.web`. */
export function blockAddress(resource: Pick<ManagedResource, 'modulePath' | 'type' | 'name' | 'kind'>): string {
  return blockName(resource.modulePath, resource.type, resource.name, nestedBlock(resource));
}

/** Null for lines that an edit added: they belong to the block of another edit. */
function holderAt(modules: ModuleReader, { file: path, start, end }: SourceEdit, rootDir: string): Holder | null {
  const file = modules.parse(path);
  for (const { attribute, blocks } of attributesIn(file.body)) {
    const inside = pathTo(attribute.value, start, end);
    if (inside === null) continue;
    const place = { file: path, dir: posix.dirname(path), path: inside };
    const [block, inner] = blocks;
    const { name } = attribute;
    if (!block) return { ...place, kind: 'tfvars', dir: rootDir, name };
    const [first = '', second = ''] = block.labels;
    if (block.type === 'locals') return { ...place, kind: 'local', name };
    if (block.type === 'variable') return { ...place, kind: 'default', name: first };
    if (block.type === 'module') return { ...place, kind: 'argument', call: first, name };
    return { ...place, kind: 'attribute', type: first, name: second, nested: inner?.type ?? null, attribute: name };
  }
  return null;
}

/** The keys that lead to the literal at `[start, end)`, which `written` is or holds. Null if it is elsewhere. */
function pathTo(written: Expression, start: number, end: number): string[] | null {
  if (start < written.range.start || end > written.range.end) return null;
  const value = unwrap(written);
  if (value.range.start === start && value.range.end === end) return [];
  if (value.kind !== 'object') return null;
  for (const [i, key] of keysIn(value).entries()) {
    const inside = key === null ? null : pathTo(value.entries[i]!.value, start, end);
    if (key !== null && inside !== null) return [key, ...inside];
  }
  return null;
}
