import { z } from 'zod';
import type { StateSource } from '../core/ports.js';
import type { ManagedResource } from '../core/types.js';
import { parseState } from '../terraform/state.js';
import { resolveAttribute } from '../terraform/trace.js';
import type { SimAccount } from './account.js';
import type { SimRepo } from './repo.js';

const SIZED: Record<ManagedResource['type'], string[]> = {
  aws_instance: ['instance_type'],
  aws_db_instance: ['instance_class'],
  aws_ebs_volume: ['type', 'iops', 'throughput'],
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
    const log: string[] = [];
    for (const resource of this.resources()) {
      const recorded = this.#attributes(resource);
      const changes: Record<string, string | number> = {};
      for (const name of SIZED[resource.type]) {
        const wanted = resolveAttribute({ files: repo.files, rootDir, varFiles }, resource, name);
        // An expression we cannot follow is one that nobody edited, so the resource stays as it is.
        if (wanted.kind === 'unknown') continue;
        const type = String(changes['type'] ?? recorded['type']);
        const value = wanted.kind === 'value' ? wanted.value : computed(name, type, recorded);
        if (value === undefined || String(value) === String(recorded[name])) continue;
        changes[name] = value;
        log.push(`${resource.address}: ${name} ${recorded[name]} -> ${value}`);
      }
      if (Object.keys(changes).length === 0) continue;
      this.account.resize(resource.id, changes);
      Object.assign(recorded, changes);
    }
    return log;
  }

  #attributes(resource: ManagedResource): Attributes {
    for (const entry of this.#document.resources) {
      if (entry.type !== resource.type) continue;
      const found = entry.instances.find(({ attributes }) =>
        [attributes['id'], attributes['identifier']].includes(resource.id),
      );
      if (found) return found.attributes;
    }
    throw new Error(`${resource.address} is not in the state`);
  }
}

/** What AWS picks when the source leaves a volume setting out. */
function computed(name: string, type: string, recorded: Attributes): number | undefined {
  if (name === 'iops') {
    return type === 'gp3' ? 3000 : Math.min(16_000, Math.max(100, 3 * Number(recorded['size'])));
  }
  if (name === 'throughput') return type === 'gp3' ? 125 : 0;
  return undefined;
}
