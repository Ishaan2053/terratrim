import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Recommendation, Refusal } from '../../src/core/types.js';
import { applyEdits } from '../../src/terraform/edit.js';
import { nestedBlock, sourceName } from '../../src/terraform/root-volume.js';
import { parseState } from '../../src/terraform/state.js';
import { planEdits } from '../../src/terraform/trace.js';
import { type Files, generated, handwritten, ROOT, VAR_FILE } from './configurations.js';
import { stateAfter } from './filled-state.js';
import { big, changesFor, codes, recommend, run, web } from './planning.js';
import { type Configuration, note, type Plan, type ResourceChange, type State, skip, Terraform } from './terraform.js';
import { edited, force, harmful, ignored } from './updates.js';

const seed = Number(process.env['TERRAFORM_SEED'] ?? 1);
const numRuns = 25;

/** The only configurations for which we cannot make up a state that Terraform leaves alone, and what it would change. */
const LEFT_OUT = {
  'an iterator that is called each': 'replace aws_instance.refuse_X["a"]',
  'hashes of other files': 'replace module.m_X.terraform_data.h_X',
};

const GENERATED = 'generated ';
const written: Record<string, Files> = {
  ...edited,
  ...Object.fromEntries(Object.entries(harmful).map(([title, { files }]) => [title, files])),
  ...ignored,
  ...handwritten,
};

describe.skipIf(skip)(`updates that Terraform plans${note}`, () => {
  const dir = skip ? '' : mkdtempSync(join(tmpdir(), 'terratrim-updates-'));
  const aws = createServer(answer);
  const before = new Map<string, Effects>();
  const afterOurs: { title: string; expected: Effects; effects: Effects }[] = [];
  const afterForced = new Map<string, Effects>();
  const answers = new Map<string, ReturnType<typeof planOf>>();

  // Everything is planned together, because Terraform takes seconds to start.
  beforeAll(async () => {
    await new Promise<void>((done) => void aws.listen(0, '127.0.0.1', done));
    const terraform = new Terraform(dir, `http://127.0.0.1:${(aws.address() as AddressInfo).port}`);
    const random = (await fc.sample(generated, { seed, numRuns })).map(
      (files, i) => [`${GENERATED}${i}`, files] as const,
    );
    const sources = [...Object.entries(written), ...random].map(([title, files]) => ({
      title,
      files: new Map(Object.entries(files)),
    }));

    // What refers to values that we make up for the first state only gets them in the second.
    const created = await terraform.plan(sources);
    const schemas = await terraform.schemas();
    let cases: Case[] = sources.map((c, i) => ({ ...c, state: stateAfter(created[i]!, schemas) }));
    const settled = await terraform.plan(cases);
    cases = cases.map((c, i) => ({ ...c, state: stateAfter(settled[i]!, schemas) }));
    for (const [i, plan] of (await terraform.plan(cases)).entries()) before.set(cases[i]!.title, effectsOf(plan));
    cases = cases.filter(({ title }) => before.get(title)!.size === 0);

    // Every edit is made alone, in a copy of its configuration.
    for (const c of cases) answers.set(c.title, planOf(c));
    const isRefused = ({ title }: Case) => title in harmful || title in ignored;
    const ours = cases
      .filter((c) => !isRefused(c))
      .flatMap(({ title, files, state }) =>
        answers.get(title)!.plans.map(({ plan, recommendations }) => {
          const own = plan.affected.map((address) => {
            const found = recommendations.find(({ resource }) => resource.address === address);
            if (!found) throw new Error(`${title}: ${address} is said to change without a recommendation`);
            return found;
          });
          const copy = { title, files: new Map([...files, ...applyEdits(files, plan.edits)]), state };
          return { ...copy, expected: promised(own) };
        }),
      );
    const forced = cases.filter(isRefused).map((c) => ({ ...c, files: force(c.files) }));
    const plans = await terraform.plan([...ours, ...forced]);
    for (const [i, { title, expected }] of ours.entries()) {
      afterOurs.push({ title, expected, effects: effectsOf(plans[i]!) });
    }
    for (const [i, { title }] of forced.entries()) afterForced.set(title, effectsOf(plans[ours.length + i]!));
  }, 900_000);

  afterAll(() => {
    aws.closeAllConnections();
    aws.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('start from states that need none, apart from the known exceptions', () => {
    const needed = [...before].filter(([, effects]) => effects.size > 0);
    const known = needed.filter(([title]) => !title.startsWith(GENERATED));
    const random = needed.filter(([title]) => title.startsWith(GENERATED));
    expect(Object.fromEntries(known.map(([title, effects]) => [title, [...effects.keys()].join()]))).toEqual(LEFT_OUT);
    // Terraform does not say whether `terraform_data` holds, for example, a map or an object, and we may guess wrong.
    for (const [title, effects] of random) {
      for (const effect of effects.keys()) expect(effect, title).toMatch(/^update (module\..+\.)?terraform_data\./);
    }
    const names = random.map(([title]) => title).join(', ');
    if (names !== '') console.log(`Left out ${random.length} of ${numRuns} generated configurations: ${names}`);
    expect(random.length).toBeLessThan(numRuns / 4);
  });

  it('are the ones we promise, in place and nothing else', () => {
    expect(afterOurs.filter(({ title }) => title.startsWith(GENERATED)).length).toBeGreaterThan(numRuns / 2);
    const alsoUnknown = new Set<string>();
    for (const { title, expected, effects } of afterOurs) {
      for (const [effect, attributes] of effects) {
        if (!('instance_type' in (expected.get(effect) ?? {}))) continue;
        for (const [name, value] of Object.entries(attributes)) {
          if (value !== UNKNOWN) continue;
          alsoUnknown.add(name);
          delete attributes[name];
        }
      }
      expect(effects, title).toEqual(expected);
    }
    // So an instance is only edited when nothing reads what Terraform no longer knows.
    expect([...alsoUnknown].sort()).toEqual(['public_dns', 'public_ip']);
    for (const name of alsoUnknown) {
      const reader = `output "x" {\n  value = aws_instance.web.${name}\n}\n`;
      expect(codes(run(web(big) + reader)), name).toEqual(['shared-source']);
    }
  });

  it('cover every attribute that Terratrim changes', () => {
    const attributes = new Set(afterOurs.flatMap(({ expected }) => [...expected.values()].flatMap(Object.keys)));
    const ofVolumes = ['iops', 'throughput'].flatMap((name) => [name, `root_block_device.0.${name}`]);
    const wanted = ['instance_type', 'instance_class', 'type', 'root_block_device.0.volume_type', ...ofVolumes];
    expect(wanted.filter((name) => !attributes.has(name))).toEqual([]);
  });

  it.each(Object.keys(edited))('are not refused: %s', (title) => {
    const { plans, refusals } = answers.get(title)!;
    expect(refusals).toEqual([]);
    expect(plans.length).toBeGreaterThan(0);
  });

  it.each(Object.entries(harmful))('would do more, so we refuse %s', (title, { refusal, others }) => {
    const { plans, refusals, recommendations } = answers.get(title)!;
    expect(plans).toEqual([]);
    expect(refusals.map(({ detail }) => detail)).toEqual([expect.stringMatching(refusal)]);
    const own = [...promised(recommendations).keys()];
    expect([...afterForced.get(title)!.keys()].sort()).toEqual([...own, ...others].sort());
  });

  it.each(Object.keys(ignored))('would do nothing, so we refuse %s', (title) => {
    const { plans, refusals } = answers.get(title)!;
    expect(plans).toEqual([]);
    expect(new Set(refusals.map(({ code }) => code))).toEqual(new Set(['ignored-by-lifecycle']));
    expect(afterForced.get(title)).toEqual(new Map());
  });

  it('need nothing from AWS but the instance types', () => {
    expect([...asked]).toEqual(['DescribeInstanceTypes']);
  });
});

interface Case extends Configuration {
  title: string;
  state: State;
}

/** What the provider has asked AWS. */
const asked = new Set<string>();

/** Before the provider changes an instance type, it asks whether both have the same architecture. */
function answer(request: IncomingMessage, response: ServerResponse): void {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    asked.add(form.get('Action') ?? `${request.method} ${request.url}`);
    const types = [...form].flatMap(([name, value]) => (name.startsWith('InstanceType.') ? [value] : []));
    const architecture = '<supportedArchitectures><item>x86_64</item></supportedArchitectures>';
    const items = types.map(
      (type) => `<item><instanceType>${type}</instanceType><processorInfo>${architecture}</processorInfo></item>`,
    );
    response.end(
      `<DescribeInstanceTypesResponse><instanceTypeSet>${items.join('')}</instanceTypeSet></DescribeInstanceTypesResponse>`,
    );
  });
}

function planOf({ files, state }: Case) {
  const resources = parseState({ version: 4, ...state }, 'us-east-1');
  const recommendations = resources.flatMap((r) => {
    const changes = r.address.includes('keep') ? [] : changesFor(r);
    return changes.length > 0 ? [recommend(r, changes)] : [];
  });
  const varFiles = files.has(`${ROOT}/${VAR_FILE}`) ? [VAR_FILE] : [];
  const { plans, refusals } = planEdits({ files, rootDir: ROOT, varFiles, resources, recommendations });
  // Every instance in state has a root volume, but not every source has a block for it.
  const isMissing = ({ detail }: Refusal) => detail.startsWith('No single, plain root_block_device');
  const missing = new Set(refusals.filter(isMissing).map(({ address }) => address));
  return {
    plans,
    refusals: refusals.filter((refusal) => !isMissing(refusal)),
    recommendations: recommendations.filter(({ resource }) => !missing.has(resource.address)),
  };
}

const UNKNOWN = '(known after apply)';

type Effects = Map<string, Record<string, unknown>>;

/** What an apply would do, and which attributes it would change. */
function effectsOf({ resources, outputs, actions, failed }: Plan): Effects {
  const effects: Effects = new Map();
  for (const { address, change } of resources) {
    if (change.actions[0] === 'no-op') continue;
    const name = change.actions.length > 1 ? 'replace' : change.actions[0];
    effects.set(`${name} ${address}`, changed(change));
  }
  for (const [name, change] of Object.entries(outputs))
    if (change.actions[0] !== 'no-op') effects.set(`output ${name}`, {});
  for (const address of actions) effects.set(`run ${address}`, {});
  for (const address of failed) effects.set(`condition of ${address}`, {});
  return effects;
}

function changed({ before, after, after_unknown }: ResourceChange['change']): Record<string, unknown> {
  const old = leaves(before);
  const now = leaves(after);
  for (const [path, isUnknown] of leaves(after_unknown)) if (isUnknown) now.set(path, UNKNOWN);
  const paths = [...new Set([...old.keys(), ...now.keys()])];
  return Object.fromEntries(
    paths.filter((path) => old.get(path) !== now.get(path)).map((path) => [path, now.get(path) ?? null]),
  );
}

/** Every value by its path. The provider does not distinguish null from an empty collection. */
function leaves(value: unknown, path: string[] = []): Map<string, unknown> {
  if (value === null || value === undefined) return new Map();
  if (typeof value !== 'object') return new Map([[path.join('.'), value]]);
  return new Map(Object.entries(value).flatMap(([name, part]) => [...leaves(part, [...path, name])]));
}

function promised(recommendations: Recommendation[]): Effects {
  const effects: Effects = new Map();
  for (const { resource, changes } of recommendations) {
    const nested = nestedBlock(resource);
    const update = `update ${nested ? resource.address.replace(`.${nested}[0]`, '') : resource.address}`;
    const own = changes.map(({ attribute, to }) => {
      const name = sourceName(resource, attribute);
      return [nested ? `${nested}.0.${name}` : name, to];
    });
    effects.set(update, { ...effects.get(update), ...Object.fromEntries(own) });
  }
  return effects;
}
