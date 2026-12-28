import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { AttributeChange, ManagedResource } from '../../src/core/types.js';
import { applyEdits } from '../../src/terraform/edit.js';
import { sameValue } from '../../src/terraform/literals.js';
import { nestedBlock, sourceName } from '../../src/terraform/root-volume.js';
import { parseState } from '../../src/terraform/state.js';
import { planEdits, resolveAttribute } from '../../src/terraform/trace.js';
import { generated, handwritten, ROOT, VAR_FILE } from './configurations.js';
import { changesFor, mainAttribute, recommend } from './planning.js';
import { note, skip, Terraform } from './terraform.js';

// Fixed so a failure can be repeated. Raise TERRAFORM_RUNS and change TERRAFORM_SEED to search further.
const seed = Number(process.env['TERRAFORM_SEED'] ?? 1);
const numRuns = Number(process.env['TERRAFORM_RUNS'] ?? 50);

const dir = skip ? '' : mkdtempSync(join(tmpdir(), 'terratrim-oracle-'));
afterAll(() => skip || rmSync(dir, { recursive: true, force: true }));

describe.skipIf(skip)(`against Terraform${note}`, () => {
  it('reads the values Terraform plans, and changes exactly what it says it changes', {
    timeout: 900_000,
  }, async () => {
    const random = await fc.sample(generated, { seed, numRuns });
    const sources = [...Object.entries(handwritten), ...random.map((files, i) => [`generated ${i}`, files] as const)];
    const problems: object[] = [];

    const created = await planAll(sources.map(([, files]) => new Map(Object.entries(files))));
    const cases = created.map(({ files, planned }, i) => {
      const [title] = sources[i]!;
      const source = { files, rootDir: ROOT, varFiles: files.has(`${ROOT}/${VAR_FILE}`) ? [VAR_FILE] : [] };
      const resources = parseState(stateOf(planned), 'us-east-1');
      const recommendations = resources.flatMap((r) => {
        const changes = r.address.includes('keep') ? [] : changesFor(r);
        return changes.length > 0 ? [recommend(r, changes)] : [];
      });
      const { plans, refusals } = planEdits({ ...source, resources, recommendations });

      const report = (details: object) => problems.push({ title, ...details, files: Object.fromEntries(files) });
      for (const r of resources) {
        const name = mainAttribute(r);
        const value = resolveAttribute(source, r, name);
        const expected = r.attributes[name];
        const same = value.kind === 'value' ? sameValue(value.value, expected) : expected === undefined;
        if (value.kind !== 'unknown' && !same) report({ address: r.address, value, expected });
      }
      const refused = refusals.map(({ address }) => address).sort();
      const wanted = recommendations.map(({ resource }) => resource.address).sort();
      const answered = [...refused, ...plans.flatMap(({ plan }) => plan.affected)].sort();
      if (!isDeepStrictEqual(answered, wanted)) report({ answered, wanted });
      if (title in handwritten) {
        const expected = wanted.filter((address) => address.includes('refuse'));
        if (!isDeepStrictEqual(refused, expected)) report({ refusals, expected });
      }
      return { files, planned, plans, refusals, report };
    });

    // Every plan is made alone, in a copy of its configuration, so that no plan can hide what another one changes.
    const edits = cases.flatMap((c) => c.plans.map((own) => ({ ...c, ...own })));
    const copies = await planAll(edits.map(({ files, plan }) => new Map([...files, ...applyEdits(files, plan.edits)])));
    copies.forEach((copy, i) => {
      const { planned: expected, plan, recommendations, report } = edits[i]!;
      const wanted = structuredClone(expected);
      for (const { resource, changes } of recommendations) {
        if (plan.affected.includes(resource.address)) for (const change of changes) set(wanted, resource, change);
      }
      for (const address of new Set([...wanted.keys(), ...copy.planned.keys()])) {
        const [want, got] = [wanted.get(address), copy.planned.get(address)];
        if (!isDeepStrictEqual(want, got)) report({ address, want, got, plan });
      }
    });
    problems.sort((a, b) => JSON.stringify(a).length - JSON.stringify(b).length);
    expect(problems.length, JSON.stringify(problems.slice(0, 3), null, 1)).toBe(0);

    // Guards against a generator that drifts into configurations that are all refused, or never.
    const some = cases.slice(-numRuns);
    const edited = some.flatMap(({ plans }) => plans.flatMap(({ plan }) => plan.affected)).length;
    const refused = some.flatMap(({ refusals }) => refusals).length;
    expect(edited).toBeGreaterThan(refused / 2);
    expect(refused).toBeGreaterThan(edited / 10);
    const trails = some.flatMap(({ plans }) => plans.map(({ plan }) => plan.trail));
    const mapped = trails.filter((trail) => trail.some(({ description }) => description.includes('["')));
    expect(mapped.length).toBeGreaterThan(trails.length / 10);
  });
});

/** What Terraform would create, by address. */
type Planned = Map<string, Instance>;

interface Instance {
  module: string | undefined;
  type: string;
  name: string;
  index: string | number | undefined;
  after: Record<string, unknown>;
  unknown: Record<string, unknown>;
}

async function planAll(all: Map<string, string>[]): Promise<{ files: Map<string, string>; planned: Planned }[]> {
  const plans = await new Terraform(dir).plan(all.map((files) => ({ files })));
  return plans.map(({ resources }, i) => {
    const planned = resources.map(({ address, module_address: module, type, name, index, change }) => {
      return [address, { module, type, name, index, after: change.after!, unknown: change.after_unknown }] as const;
    });
    return { files: all[i]!, planned: new Map(planned) };
  });
}

/** The state after applying `planned`. */
function stateOf(planned: Planned): unknown {
  const resources = [...planned].map(([address, { module, type, name, index, after }]) => {
    const blocks = (after['root_block_device'] ?? []) as object[];
    const root = blocks.map((block) => ({ ...block, volume_id: `${address}/root` }));
    const attributes = { ...after, id: address, identifier: address, root_block_device: root };
    return { module, mode: 'managed', type, name, instances: [{ index_key: index, attributes }] };
  });
  return { version: 4, resources };
}

/** Makes `change` in a plan: the value is known now, and nothing else is different. */
function set(planned: Planned, resource: ManagedResource, { attribute, to }: AttributeChange): void {
  const nested = nestedBlock(resource);
  const instance = planned.get(nested ? resource.address.replace(/\.root_block_device\[0\]$/, '') : resource.address)!;
  const part = (of: 'after' | 'unknown') => (nested ? (instance[of][nested] as Instance['after'][])[0]! : instance[of]);
  const name = sourceName(resource, attribute);
  part('after')[name] = to;
  delete part('unknown')[name];
}
