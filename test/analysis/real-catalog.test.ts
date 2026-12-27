import { expect, it } from 'vitest';
import { createAnalysis } from '../support/analysis.js';
import { GIB, hourly, RANGE, resource } from './fixtures.js';

it('works with the shipped catalog', async () => {
  const analysis = await createAnalysis();
  const common = { tags: {}, range: RANGE };
  const cpu = hourly('cpu_percent', 10);
  const results = [
    analysis.evaluate({
      ...common,
      resource: resource('ec2', { instance_type: 'm5.xlarge' }),
      series: [cpu, hourly('memory_used_percent', 20), hourly('network_bytes_per_second', 1e6)],
    }),
    ...['postgres', 'mysql', 'mariadb'].map((engine) =>
      analysis.evaluate({
        ...common,
        resource: resource('rds', { instance_class: 'db.m5.xlarge', engine }),
        series: [
          cpu,
          hourly('freeable_memory_bytes', 12 * GIB),
          hourly('db_connections', 10),
          hourly('read_latency_seconds', 0.001),
          hourly('write_latency_seconds', 0.001),
        ],
      }),
    ),
    analysis.evaluate({
      ...common,
      resource: resource('ebs', { type: 'gp2', size: 100 }),
      series: [hourly('volume_iops', 100), hourly('volume_throughput_mibps', 10)],
    }),
  ];
  expect(results.map((r) => (r.ok ? r.recommendation.changes[0]?.to : r.refusal))).toEqual([
    'm5.large',
    'db.m5.large',
    'db.m5.large',
    'db.m5.large',
    'gp3',
  ]);
});
