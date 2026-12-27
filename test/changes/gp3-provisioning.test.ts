import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runCli } from '../../src/cli/cli.js';
import type { Cloud } from '../../src/core/ports.js';
import type { DomainEvent } from '../../src/events/events.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { VirtualClock } from '../../src/sim/clock.js';
import { SimRepo } from '../../src/sim/repo.js';
import { SIM_OPTIONS } from '../../src/sim/world.js';
import { createWorkflow } from '../support/workflow.js';

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const SOURCE = `variable "iops" {
  default = 9000
}

resource "aws_ebs_volume" "data" {
  availability_zone = "us-east-1a"
  size              = 500
  type              = "gp3"
  iops              = var.iops
  throughput        = 500
}
`;
const LOWERED = SOURCE.replace('9000', '3000').replace('= 500\n}', '= 125\n}');
const DOCUMENT = {
  version: 4,
  resources: [
    {
      mode: 'managed',
      type: 'aws_ebs_volume',
      name: 'data',
      instances: [
        {
          attributes: {
            id: 'vol-1',
            availability_zone: 'us-east-1a',
            size: 500,
            type: 'gp3',
            iops: 9000,
            throughput: 500,
          },
        },
      ],
    },
  ],
};

function volume() {
  const live = { type: 'gp3', iops: 9000, throughput: 500 };
  const load = { value: 50 };
  const cloud: Cloud = {
    tags: async () => ({}),
    sizeHistory: async (_, { from }) => ({ changedAt: null, knownFrom: from }),
    liveAttributes: async () => ({ ...live }),
    metrics: async (_, names, { from, to }) => {
      const start = Math.ceil(from / HOUR);
      const count = Math.floor(to / HOUR) - start;
      const points = Array.from({ length: count }, (_, i) => ({ t: (start + i) * HOUR, v: load.value }));
      return names.map((metric) => ({ metric, periodSeconds: 3600, points }));
    },
  };
  return { cloud, live, load };
}

it('lowers both figures, reverts when the volume is held at them, and does not ask again', async () => {
  const { cloud, live, load } = volume();
  const store = new SqliteChangeStore(':memory:');
  const clock = new VirtualClock(NOW);
  const repo = new SimRepo(new Map([['main.tf', SOURCE]]));
  const ports = { cloud, forge: repo.forge, stateSource: { load: async () => [DOCUMENT] }, store, clock };
  const events: DomainEvent[] = [];
  const workflow = await createWorkflow(ports, SIM_OPTIONS, events);
  const state = () => store.list()[0]?.state;

  await workflow.scan();
  await workflow.advance();
  expect(repo.pull(1).request.title).toBe(
    'Resize aws_ebs_volume.data to iops 3000, throughput 125 (saves about $45.00/month)',
  );
  repo.merge(1);
  expect(repo.files.get('main.tf')).toBe(LOWERED);
  await workflow.advance();

  Object.assign(live, { iops: 3000, throughput: 125 });
  await workflow.advance();
  expect(state()).toBe('watching');
  load.value = 124;
  clock.advance(6 * HOUR);
  await workflow.advance();
  await workflow.advance();
  expect(state()).toBe('revert_open');
  repo.merge(2);
  expect(repo.files.get('main.tf')).toBe(SOURCE);
  await workflow.advance();
  expect(state()).toBe('reverted');

  // Two weeks later the load asks for other figures, which is no new proposal.
  Object.assign(live, { iops: 9000, throughput: 500 });
  clock.advance(15 * 24 * HOUR);
  await workflow.scan();
  await workflow.advance();
  expect(JSON.stringify(events)).toContain('closed or reverted before: 1');
  expect(repo.pulls).toHaveLength(2);
  store.close();
});

it('does not undo a performance increase on data that the old limit capped', async () => {
  const { cloud } = volume();
  const raisedAt = NOW - 24 * HOUR;
  const sizeHistory: Cloud['sizeHistory'] = async (_, { from }) => ({
    changedAt: null,
    knownFrom: Math.max(from, raisedAt),
  });
  const store = new SqliteChangeStore(':memory:');
  const clock = new VirtualClock(NOW);
  const repo = new SimRepo(new Map([['main.tf', SOURCE]]));
  const stateSource = { load: async () => [DOCUMENT] };
  const ports = { cloud: { ...cloud, sizeHistory }, forge: repo.forge, stateSource, store, clock };
  const workflow = await createWorkflow(ports, SIM_OPTIONS);

  await workflow.scan();
  expect(store.list()).toEqual([]);
  expect(store.refusals()).toMatchObject([{ code: 'insufficient-data' }]);
  clock.advance(14 * 24 * HOUR);
  await workflow.scan();
  expect(store.list()).toHaveLength(1);
  store.close();
});

it.each([
  ['iops', SOURCE.replace('  iops              = var.iops\n', ''), 'iops is not set'],
  ['throughput', SOURCE.replace('= 500\n}', '= max(500, 1)\n}'), 'main.tf:10'],
])('explains that %s cannot be traced', async (_, source, detail) => {
  const dir = await mkdtemp(join(tmpdir(), 'terratrim-'));
  try {
    await writeFile(join(dir, 'main.tf'), source);
    await writeFile(join(dir, 'terraform.tfstate'), JSON.stringify(DOCUMENT));
    let out = '';
    await runCli(['explain', '--state', 'terraform.tfstate', 'aws_ebs_volume.data'], {
      env: {},
      cwd: dir,
      out: (text) => {
        out += text;
      },
      err: (text) => {
        out += text;
      },
      isTty: false,
      columns: 200,
      now: () => NOW,
      cloud: volume().cloud,
    });
    expect(out).toContain('Left alone: untraceable-expression');
    expect(out).toContain(detail);
    expect(out).toContain('The measurements support iops 9000 -> 3000, throughput 500 -> 125');
    // It is about the figures, so the place of the volume type would not help.
    expect(out).not.toContain('aws_ebs_volume.data.type');
  } finally {
    await rm(dir, { recursive: true });
  }
});
