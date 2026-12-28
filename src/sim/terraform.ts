import { z } from 'zod';
import type { StateSource } from '../core/ports.js';
import type { FileSet, ManagedResource, ResourceKind } from '../core/types.js';
import { nestedBlock, sourceName } from '../terraform/root-volume.js';
import { parseState } from '../terraform/state.js';
import { resolveAttribute } from '../terraform/trace.js';
import type { SimAccount } from './account.js';
import type { SimRepo } from './repo.js';

/** By kind and not by type, because a root volume is part of an `aws_instance`. */
export const SIZED: Readonly<Record<ResourceKind, readonly string[]>> = {
  ec2: ['instance_type'],
  rds: ['instance_class'],
  ebs: ['type', 'iops', 'throughput'],
};

const stateDocument = z.looseObject({
  resources: z.array(
    z.looseObject({
      type: z.string(),
      instances: z.array(z.looseObject({ attributes: z.record(z.string(), z.unknown()) })),
    }),
  ),
});
type Attributes = Record<string, unknown>;

/**
 * The part of `terraform apply` that matters here: it reads the merged source, changes the pretend account where the two
 * differ, and records the result in state. It stands for the user's own pipeline, which Terratrim never runs.
 */
export class SimTerraform {
  readonly #document: z.infer<typeof stateDocument>;
  #applied: FileSet | null = null;
  readonly stateSource: StateSource = { load: async () => [structuredClone(this.#document)] };

  constructor(
    document: unknown,
    private readonly source: { repo: SimRepo; rootDir: string; varFiles: string[] },
    private readonly account: SimAccount,
  ) {
    this.#document = stateDocument.parse(structuredClone(document));
  }

  resources(): ManagedResource[] {
    return parseState(this.#document, 'us-east-1');
  }

  /** Returns a line per changed attribute. */
  apply(): string[] {
    const { repo, rootDir, varFiles } = this.source;
    const { files } = repo;
    // The simulation applies every hour, and only this writes to the state.
    if (files === this.#applied) return [];
    this.#applied = files;
    const log: string[] = [];
    for (const resource of this.resources()) {
      const recorded = this.#attributes(resource);
      const changes: Record<string, string | number> = {};
      for (const name of SIZED[resource.kind]) {
        const wanted = resolveAttribute({ files, rootDir, varFiles }, resource, name);
        const key = sourceName(resource, name);
        // An expression we cannot follow is one that nobody edited, so the resource stays as it is.
        if (wanted.kind === 'unknown') continue;
        const type = String(changes['type'] ?? recorded[sourceName(resource, 'type')]);
        const value =
          wanted.kind === 'value' ? wanted.value : computed(name, type, Number(recorded[sourceName(resource, 'size')]));
        if (value === undefined || String(value) === String(recorded[key])) continue;
        changes[name] = value;
        log.push(`${resource.address}: ${name} ${recorded[key]} -> ${value}`);
      }
      if (Object.keys(changes).length === 0) continue;
      this.account.resize(resource.id, changes);
      for (const [name, value] of Object.entries(changes)) recorded[sourceName(resource, name)] = value;
    }
    return log;
  }

  #attributes(resource: ManagedResource): Attributes {
    const block = nestedBlock(resource);
    for (const entry of this.#document.resources) {
      if (entry.type !== resource.type) continue;
      for (const { attributes } of entry.instances) {
        const own = block === null ? attributes : firstBlock(attributes[block]);
        if (own && [own['id'], own['identifier'], own['volume_id']].includes(resource.id)) return own;
      }
    }
    throw new Error(`${resource.address} is not in the state`);
  }
}

/** The object in the document itself and not a parsed copy, because applying writes to it. */
function firstBlock(blocks: unknown): Attributes | undefined {
  const first: unknown = Array.isArray(blocks) ? blocks[0] : undefined;
  return typeof first === 'object' && first !== null ? (first as Attributes) : undefined;
}

/** What AWS picks when the source leaves a volume setting out. */
function computed(name: string, type: string, size: number): number | undefined {
  if (name === 'iops') {
    return type === 'gp3' ? 3000 : Math.min(16_000, Math.max(100, 3 * size));
  }
  if (name === 'throughput') return type === 'gp3' ? 125 : 0;
  return undefined;
}
