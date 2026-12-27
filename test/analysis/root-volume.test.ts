import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Cloud } from '../../src/core/ports.js';
import type { ManagedResource } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { VirtualClock } from '../../src/sim/clock.js';
import { SimRepo } from '../../src/sim/repo.js';
import { SIM_OPTIONS } from '../../src/sim/world.js';
import { createAnalysis } from '../support/analysis.js';
import { createWorkflow } from '../support/workflow.js';
import { catalog, DAY, hourly, RANGE, resource } from './fixtures.js';

const HOUR = DAY / 24;
let store: SqliteChangeStore;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => store.close());

const analysis = await createAnalysis(catalog);
const root = (attributes: Record<string, unknown>): ManagedResource => ({
  ...resource('ebs', { type: 'gp2', ...attributes }),
  type: 'aws_instance',
});
const evaluate = (it: ManagedResource, iops = 500) =>
  analysis.evaluate({
    resource: it,
    tags: {},
    range: RANGE,
    series: [
      hourly('volume_iops', iops),
      hourly('volume_throughput_mibps', 20),
      hourly('volume_peak_iops', iops),
      hourly('volume_peak_throughput_mibps', 20),
    ],
  });

it('follows the tags of the instance', () => {
  expect(evaluate(root({ size: 100, instance_tags: { Name: 'web' } })).ok).toBe(true);
  expect(evaluate(root({ size: 100, instance_tags: { 'terratrim:ignore': 'true' } }))).toMatchObject({
    refusal: { detail: 'opted out by tag' },
  });
  expect(evaluate(root({ size: 100, instance_tags: { 'aws:autoscaling:groupName': 'g' } }))).toMatchObject({
    refusal: { code: 'autoscaled' },
  });
});

it('refuses IOPS that the provider would not send', () => {
  // 2000 GiB of gp2 has 6000 IOPS. Asking for the same number is no change to the provider, and AWS would pick 3000.
  expect(evaluate(root({ size: 2000, iops: 6000 }), 6000)).toMatchObject({ refusal: { code: 'already-right-sized' } });
  expect(evaluate(resource('ebs', { type: 'gp2', size: 2000, iops: 6000 }), 6000).ok).toBe(true);
  expect(evaluate(root({ size: 2000, iops: 6000 }), 4000).ok).toBe(true);
  // 3000 is what AWS picks anyway.
  expect(evaluate(root({ size: 1000, iops: 3000 }), 2900).ok).toBe(true);
});

it('goes through the whole workflow, from the scan to a verified change', async () => {
  const source = `resource "aws_instance" "web" {
  instance_type = "m6i.large"
  root_block_device {
    volume_type = "gp2"
    volume_size = 400
  }
}
`;
  const attributes = {
    id: 'i-1',
    instance_type: 'm6i.large',
    root_block_device: [{ volume_id: 'vol-1', volume_type: 'gp2', volume_size: 400, iops: 1200, throughput: 0 }],
  };
  const document = {
    version: 4,
    resources: [{ mode: 'managed', type: 'aws_instance', name: 'web', instances: [{ attributes }] }],
  };
  const clock = new VirtualClock(RANGE.to);
  const repo = new SimRepo(new Map([['main.tf', source]]));
  const volume = { type: 'gp2', iops: 1200, throughput: 0 };
  const cloud: Cloud = {
    tags: async () => ({}),
    sizeHistory: async (_, { from }) => ({ changedAt: null, knownFrom: from }),
    liveAttributes: async ({ id }) => (id === 'vol-1' ? { ...volume } : { instance_type: 'm6i.large' }),
    metrics: async ({ id }, names, { from, to }) => {
      if (id !== 'vol-1') return [];
      const start = Math.ceil(from / HOUR);
      const points = Array.from({ length: Math.floor(to / HOUR) - start }, (_, i) => ({
        t: (start + i) * HOUR,
        v: 50,
      }));
      return names.map((metric) => ({ metric, periodSeconds: 3600, points }));
    },
  };
  const ports = { cloud, forge: repo.forge, stateSource: { load: async () => [document] }, store, clock };
  const workflow = await createWorkflow(ports, SIM_OPTIONS);
  const state = () => store.list()[0]?.state;

  await workflow.scan();
  await workflow.advance();
  expect(store.refusals().map((r) => r.address)).toEqual(['aws_instance.web']);
  expect(repo.pulls).toHaveLength(1);
  expect(repo.pull(1).request.title).toContain('aws_instance.web.root_block_device[0] to gp3');

  repo.merge(1);
  expect(repo.files.get('main.tf')).toBe(
    source.replace('volume_type = "gp2"', 'volume_type = "gp3"\n    iops        = 3000\n    throughput  = 125'),
  );
  await workflow.advance();
  await workflow.advance();
  expect(state()).toBe('merged');

  Object.assign(volume, { type: 'gp3', iops: 3000, throughput: 125 });
  await workflow.advance();
  expect(state()).toBe('watching');
  clock.advance(8 * DAY);
  await workflow.advance();
  expect(state()).toBe('verified');
});
