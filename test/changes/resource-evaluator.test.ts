import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ResourceEvaluator } from '../../src/changes/resource-evaluator.js';
import type { Cloud, SizeHistory } from '../../src/core/ports.js';
import type { Change, ManagedResource, MetricName } from '../../src/core/types.js';
import { SqliteChangeStore } from '../../src/persistence/sqlite-change-store.js';
import { SIM_OPTIONS } from '../../src/sim/world.js';
import { createAnalysis } from '../support/analysis.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000 - (1_800_000_000_000 % DAY);
const ago = (days: number) => NOW - days * DAY;
const analysis = await createAnalysis();

let store: SqliteChangeStore;
beforeEach(() => {
  store = new SqliteChangeStore(':memory:');
});
afterEach(() => store.close());

const web: ManagedResource = {
  address: 'aws_instance.web',
  modulePath: [],
  type: 'aws_instance',
  name: 'web',
  kind: 'ec2',
  id: 'i-1',
  region: 'us-east-1',
  attributes: { instance_type: 'm5.2xlarge' },
};

/** 5.6 busy cores for six hours, `peakDaysAgo`, on an instance that had 16 vCPU until `resizedAt` and has 8 since. */
function evaluate(resizedAt: number, peakDaysAgo: number, history: Partial<SizeHistory> = {}, dataFrom = 0) {
  const cores = (t: number) => (t >= ago(peakDaysAgo) && t < ago(peakDaysAgo) + 6 * HOUR ? 5.6 : 0.8);
  const value = (metric: MetricName, t: number): number => {
    if (metric === 'cpu_percent') return (cores(t) / (t < resizedAt ? 16 : 8)) * 100;
    return metric === 'memory_used_percent' ? 20 : 0;
  };
  const cloud: Cloud = {
    tags: async () => ({}),
    liveAttributes: async () => ({ instance_type: 'm5.2xlarge' }),
    sizeHistory: async (_, { from }) => ({ changedAt: null, knownFrom: from, ...history }),
    metrics: async (_, names, { from, to }) => {
      const times = Array.from({ length: Math.floor((to - from) / HOUR) }, (_, i) => from + i * HOUR).filter(
        (t) => t >= dataFrom,
      );
      return names.map((metric) => ({
        metric,
        periodSeconds: 3600,
        points: times.map((t) => ({ t, v: value(metric, t) })),
      }));
    },
  };
  return new ResourceEvaluator(cloud, { now: () => NOW }, store, analysis, SIM_OPTIONS).evaluate(web);
}
const smaller = { recommendation: { changes: [{ to: 'm5.xlarge' }] } };
const uncertain = { refusal: { code: 'insufficient-data' } };

function finished(more: Pick<Change, 'state' | 'deployedAt' | 'updatedAt'>, address = web.address): void {
  store.insert({
    id: address,
    createdAt: ago(40),
    baseCommit: 'c',
    recommendations: [
      {
        resource: { ...web, address },
        changes: [{ attribute: 'instance_type', from: 'm5.4xlarge', to: 'm5.2xlarge' }],
        monthlySavingUsd: 1,
        evidence: [],
        caveats: [],
        guards: [],
      },
    ],
    plan: { edits: [], trail: [], affected: [address] },
    prNumber: 1,
    mergeCommit: 'm',
    revertPrNumber: null,
    reason: null,
    ...more,
  });
}

describe('a resource that changed size', () => {
  it('is not measured by what it did on the larger size', async () => {
    finished({ state: 'verified', deployedAt: ago(7), updatedAt: NOW });
    expect(await evaluate(ago(7), 10)).toMatchObject(uncertain);
  });

  it('is measured from the deployment, and not from the end of the watch', async () => {
    finished({ state: 'verified', deployedAt: ago(15), updatedAt: ago(8) });
    expect(await evaluate(ago(15), 18)).toMatchObject(smaller);
  });

  it('starts again after a revert, which is another resize', async () => {
    finished({ state: 'reverted', deployedAt: ago(20), updatedAt: ago(5) });
    expect(await evaluate(ago(5), 10)).toMatchObject(uncertain);
  });

  it('is not confused by changes to other resources', async () => {
    finished({ state: 'verified', deployedAt: ago(7), updatedAt: NOW }, 'aws_instance.other');
    expect(await evaluate(0, 30)).toMatchObject(smaller);
  });

  it('is measured from the last change AWS has seen', async () => {
    expect(await evaluate(ago(7), 10, { changedAt: ago(7) })).toMatchObject(uncertain);
    expect(await evaluate(ago(15), 18, { changedAt: ago(15) })).toMatchObject(smaller);
  });
});

describe('metrics from before AWS can vouch for the size', () => {
  it('cannot justify a change', async () => {
    expect(await evaluate(0, 30, { knownFrom: ago(13) })).toMatchObject(uncertain);
    expect(await evaluate(0, 30, { knownFrom: ago(14) })).toMatchObject(smaller);
  });

  it('need not exist for an instance that is younger than the lookback', async () => {
    for (const age of [14, 15, 18, 20]) {
      expect(await evaluate(0, 30, { knownFrom: ago(age) }, ago(age)), `${age} days`).toMatchObject(smaller);
    }
    expect(await evaluate(0, 30, { knownFrom: ago(13) }, ago(13))).toMatchObject(uncertain);
  });

  it('can prevent a change even if most of them are missing', async () => {
    const result = await evaluate(0, 18, { knownFrom: ago(14) }, ago(18));
    expect(result).toMatchObject({ recommendation: { changes: [{ to: 'm6a.2xlarge' }] } });
  });

  it('can still prevent one', async () => {
    // The newer generation of the same size still fits.
    const result = await evaluate(0, 18, { knownFrom: ago(14) });
    expect(result).toMatchObject({ recommendation: { changes: [{ to: 'm6a.2xlarge' }] } });
  });
});
