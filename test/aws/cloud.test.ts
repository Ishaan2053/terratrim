import {
  CloudWatchClient,
  GetMetricDataCommand,
  type GetMetricDataCommandInput,
  ListMetricsCommand,
} from '@aws-sdk/client-cloudwatch';
import { DescribeInstancesCommand, DescribeVolumesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { DescribeDBInstancesCommand, RDSClient } from '@aws-sdk/client-rds';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { AwsCloud } from '../../src/aws/cloud.js';
import type { ManagedResource, ResourceKind } from '../../src/core/types.js';

const cw = mockClient(CloudWatchClient);
const ec2 = mockClient(EC2Client);
const rds = mockClient(RDSClient);
beforeEach(() => {
  cw.reset();
  ec2.reset();
  rds.reset();
});

const cloud = new AwsCloud({ fallbackRegion: 'us-east-1' });
const TYPES = { ec2: 'aws_instance', rds: 'aws_db_instance', ebs: 'aws_ebs_volume' } as const;
const resource = (kind: ResourceKind, id: string, attributes: Record<string, unknown> = {}): ManagedResource => ({
  address: `${TYPES[kind]}.x`,
  modulePath: [],
  type: TYPES[kind],
  name: 'x',
  kind,
  id,
  region: 'eu-west-1',
  attributes,
});
const web = resource('ec2', 'i-1');
const HOUR = 3_600_000;
const range = { from: 0, to: 4 * HOUR };
const at = (...hours: number[]) => hours.map((h) => new Date(h * HOUR));
const requests = (): GetMetricDataCommandInput[] =>
  cw.commandCalls(GetMetricDataCommand).map((call) => call.args[0].input);
const awsError = (name: string) => Object.assign(new Error('from aws'), { name });

describe('metrics', () => {
  it('asks for whole periods only', async () => {
    cw.on(GetMetricDataCommand).resolves({});
    await cloud.metrics(web, ['cpu_percent'], { from: 1, to: 3 * HOUR + 1 }, 3600);
    expect(requests()[0]).toMatchObject({ StartTime: new Date(HOUR), EndTime: new Date(3 * HOUR) });
  });

  it('makes no call when no whole period fits, and rejects unusable periods', async () => {
    expect(await cloud.metrics(web, ['cpu_percent'], { from: 1, to: HOUR + 1 }, 3600)).toEqual([]);
    expect(cw.calls()).toHaveLength(0);
    await expect(cloud.metrics(web, ['cpu_percent'], range, 90)).rejects.toThrow(/multiple of 60/);
  });

  it('joins pages, sorts, and omits metrics without data instead of returning zeros', async () => {
    cw.on(GetMetricDataCommand)
      .resolvesOnce({ MetricDataResults: [{ Id: 'q0', Timestamps: at(2, 1), Values: [20, 10] }], NextToken: 'n' })
      .resolvesOnce({
        MetricDataResults: [
          { Id: 'q0', Timestamps: at(3, 2), Values: [30, 20] },
          { Id: 'q1', Timestamps: [], Values: [] },
        ],
      });
    expect(await cloud.metrics(web, ['cpu_percent', 'status_check_failed'], range, 3600)).toEqual([
      {
        metric: 'cpu_percent',
        periodSeconds: 3600,
        points: [
          { t: HOUR, v: 10 },
          { t: 2 * HOUR, v: 20 },
          { t: 3 * HOUR, v: 30 },
        ],
      },
    ]);
    expect(requests().map((r) => r.NextToken)).toEqual([undefined, 'n']);
  });

  it('reads the worst freeable memory, by database name rather than resource id', async () => {
    cw.on(GetMetricDataCommand).resolves({});
    const db = resource('rds', 'db-ABC123', { identifier: 'orders' });
    await cloud.metrics(db, ['freeable_memory_bytes', 'cpu_percent'], range, 3600);
    const stats = requests()[0]?.MetricDataQueries?.map((q) => q.MetricStat);
    expect(stats).toMatchObject([
      {
        Stat: 'Minimum',
        Metric: { MetricName: 'FreeableMemory', Dimensions: [{ Name: 'DBInstanceIdentifier', Value: 'orders' }] },
      },
      { Stat: 'Maximum', Metric: { MetricName: 'CPUUtilization' } },
    ]);
  });

  it('derives volume rates from sums', async () => {
    cw.on(GetMetricDataCommand).resolves({});
    await cloud.metrics(resource('ebs', 'vol-1'), ['volume_iops', 'volume_throughput_mibps'], range, 300);
    const queries = requests()[0]?.MetricDataQueries ?? [];
    expect(queries.filter((q) => q.ReturnData).map((q) => [q.Id, q.Expression])).toEqual([
      ['q0', '(q0a+q0b)/PERIOD(q0a)'],
      ['q1', '(q1a+q1b)/PERIOD(q1a)/1048576'],
    ]);
    const inputs = queries.filter((q) => !q.ReturnData);
    expect(inputs.map((q) => [q.Id, q.MetricStat?.Metric?.MetricName, q.MetricStat?.Stat])).toEqual([
      ['q0a', 'VolumeReadOps', 'Sum'],
      ['q0b', 'VolumeWriteOps', 'Sum'],
      ['q1a', 'VolumeReadBytes', 'Sum'],
      ['q1b', 'VolumeWriteBytes', 'Sum'],
    ]);
  });

  it('merges every agent dimension set, since a resize starts a new one', async () => {
    const dims = (type: string) => [
      { Name: 'InstanceId', Value: 'i-1' },
      { Name: 'InstanceType', Value: type },
    ];
    cw.on(ListMetricsCommand)
      .resolvesOnce({
        Metrics: [
          { MetricName: 'mem_used_percent', Dimensions: dims('m5.xlarge') },
          { MetricName: 'swap_used_percent', Dimensions: dims('m5.xlarge') },
        ],
        NextToken: 'n',
      })
      .resolvesOnce({ Metrics: [{ MetricName: 'Memory % Committed Bytes In Use', Dimensions: dims('m5.large') }] });
    cw.on(GetMetricDataCommand).resolves({
      MetricDataResults: [
        { Id: 'q0', Timestamps: at(1, 2), Values: [40, 41] },
        { Id: 'q1', Timestamps: at(2, 3), Values: [80, 82] },
      ],
    });
    const [memory] = await cloud.metrics(web, ['memory_used_percent'], range, 3600);
    expect(memory?.points.map((p) => p.v)).toEqual([40, 80, 82]);
    expect(requests()[0]?.MetricDataQueries?.map((q) => q.MetricStat?.Metric?.Dimensions)).toEqual([
      dims('m5.xlarge'),
      dims('m5.large'),
    ]);
  });

  it('omits memory without querying data when there is no agent', async () => {
    cw.on(ListMetricsCommand).resolves({ Metrics: [] });
    expect(await cloud.metrics(web, ['memory_used_percent'], range, 3600)).toEqual([]);
    expect(requests()).toHaveLength(0);
  });

  it('splits at 500 queries without separating an expression from its inputs', async () => {
    cw.on(ListMetricsCommand).resolves({
      Metrics: Array.from({ length: 498 }, (_, i) => ({
        MetricName: 'mem_used_percent',
        Dimensions: [{ Name: 'n', Value: `${i}` }],
      })),
    });
    cw.on(GetMetricDataCommand).resolves({});
    await cloud.metrics(web, ['memory_used_percent', 'network_bytes_per_second'], range, 3600);
    expect(requests().map((r) => r.MetricDataQueries?.length)).toEqual([498, 3]);
  });

  it.each(['InternalError', 'Forbidden'] as const)('throws on %s instead of reporting a gap', async (StatusCode) => {
    cw.on(GetMetricDataCommand).resolves({ MetricDataResults: [{ Id: 'q0', StatusCode }] });
    await expect(cloud.metrics(web, ['cpu_percent'], range, 3600)).rejects.toThrow(StatusCode);
  });
});

describe('live state', () => {
  it('reports the running class while a database resize is pending', async () => {
    rds.on(DescribeDBInstancesCommand, { DBInstanceIdentifier: 'orders' }).resolves({
      DBInstances: [
        {
          DBInstanceClass: 'db.m5.xlarge',
          PendingModifiedValues: { DBInstanceClass: 'db.m5.large' },
          TagList: [{ Key: 'team', Value: 'shop' }, { Key: 'empty' }],
        },
      ],
    });
    const db = resource('rds', 'db-ABC123', { identifier: 'orders' });
    expect(await cloud.liveAttributes(db)).toEqual({ instance_class: 'db.m5.xlarge' });
    expect(await cloud.tags(db)).toEqual({ team: 'shop', empty: '' });
  });

  it('refuses to look a database up by resource id', async () => {
    await expect(cloud.liveAttributes(resource('rds', 'db-ABC123'))).rejects.toThrow(/no identifier/);
  });

  it('maps volume attributes and leaves out those AWS does not report', async () => {
    ec2
      .on(DescribeVolumesCommand)
      .resolvesOnce({ Volumes: [{ VolumeId: 'vol-1', VolumeType: 'gp3', Iops: 3000, Throughput: 125 }] })
      .resolvesOnce({ Volumes: [{ VolumeId: 'vol-1', VolumeType: 'gp2', Iops: 300 }] });
    const volume = resource('ebs', 'vol-1');
    expect(await cloud.liveAttributes(volume)).toEqual({ type: 'gp3', iops: 3000, throughput: 125 });
    expect(await cloud.liveAttributes(volume)).toEqual({ type: 'gp2', iops: 300 });
  });

  it('distinguishes a running instance from a terminated one', async () => {
    const instance = (Name: 'running' | 'terminated') => ({
      Reservations: [{ Instances: [{ InstanceId: 'i-1', InstanceType: 'm5.large' as const, State: { Name } }] }],
    });
    ec2.on(DescribeInstancesCommand).resolvesOnce(instance('running')).resolvesOnce(instance('terminated'));
    expect(await cloud.liveAttributes(web)).toEqual({ instance_type: 'm5.large' });
    expect(await cloud.liveAttributes(web)).toBeNull();
  });

  it('maps not-found to null, but lets other errors through', async () => {
    ec2.on(DescribeInstancesCommand).rejects(awsError('InvalidInstanceID.NotFound'));
    ec2.on(DescribeVolumesCommand).rejects(awsError('InvalidVolume.NotFound'));
    rds.on(DescribeDBInstancesCommand).rejects(awsError('DBInstanceNotFoundFault'));
    for (const gone of [web, resource('ebs', 'vol-1'), resource('rds', 'orders')]) {
      expect(await cloud.liveAttributes(gone)).toBeNull();
      expect(await cloud.tags(gone)).toEqual({});
    }
    ec2.on(DescribeInstancesCommand).rejects(awsError('UnauthorizedOperation'));
    await expect(cloud.liveAttributes(web)).rejects.toThrow('from aws');
  });
});

it('keeps one client per region and falls back when the resource has none', async () => {
  const regions: string[] = [];
  const counted = new AwsCloud(
    { fallbackRegion: 'us-east-1' },
    {
      ec2: (region) => {
        regions.push(region);
        return new EC2Client({ region });
      },
    },
  );
  ec2.on(DescribeInstancesCommand).resolves({});
  await counted.tags(web);
  await counted.tags(web);
  await counted.tags({ ...web, region: '' });
  expect(regions).toEqual(['eu-west-1', 'us-east-1']);
});
