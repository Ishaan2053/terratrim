import {
  CloudWatchClient,
  type Dimension,
  GetMetricDataCommand,
  ListMetricsCommand,
  type MetricDataQuery,
} from '@aws-sdk/client-cloudwatch';
import {
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  type Instance,
  type Volume,
} from '@aws-sdk/client-ec2';
import { type DBInstance, DescribeDBInstancesCommand, RDSClient } from '@aws-sdk/client-rds';
import type { Cloud } from '../core/ports.js';
import type { DataPoint, ManagedResource, MetricName, ResourceKind, Series, TimeRange } from '../core/types.js';

export interface AwsClientFactories {
  cloudwatch(region: string): CloudWatchClient;
  ec2(region: string): EC2Client;
  rds(region: string): RDSClient;
}

type Stat = 'Maximum' | 'Minimum' | 'Sum';
type MetricSpec =
  | { from: 'metric'; name: string; stat: Stat }
  /** Adds an in/out or read/write pair; `math` turns `a` and `b` into the final unit. */
  | { from: 'pair'; names: [string, string]; stat: Stat; math: (a: string, b: string) => string }
  | { from: 'agent'; names: readonly string[] };

/** Queries that must travel in one request, because an expression can only refer to ids beside it. */
interface QueryGroup {
  metric: MetricName;
  resultId: string;
  queries: MetricDataQuery[];
}

const MAX_QUERIES = 500;
const NAMESPACE: Record<ResourceKind, string> = { ec2: 'AWS/EC2', rds: 'AWS/RDS', ebs: 'AWS/EBS' };

// Counters only have a meaningful Sum, so these rates are averages over the period, not its worst moment. They
// understate bursts shorter than the period; callers need headroom to allow for that.
const perSecond = (a: string, b: string): string => `(${a}+${b})/PERIOD(${a})`;

const METRIC_SPECS: Record<ResourceKind, Partial<Record<MetricName, MetricSpec>>> = {
  ec2: {
    cpu_percent: { from: 'metric', name: 'CPUUtilization', stat: 'Maximum' },
    // Linux and Windows agents publish different names.
    memory_used_percent: { from: 'agent', names: ['mem_used_percent', 'Memory % Committed Bytes In Use'] },
    network_bytes_per_second: { from: 'pair', names: ['NetworkIn', 'NetworkOut'], stat: 'Sum', math: perSecond },
    status_check_failed: { from: 'metric', name: 'StatusCheckFailed', stat: 'Maximum' },
  },
  rds: {
    cpu_percent: { from: 'metric', name: 'CPUUtilization', stat: 'Maximum' },
    freeable_memory_bytes: { from: 'metric', name: 'FreeableMemory', stat: 'Minimum' },
    db_connections: { from: 'metric', name: 'DatabaseConnections', stat: 'Maximum' },
    read_latency_seconds: { from: 'metric', name: 'ReadLatency', stat: 'Maximum' },
    write_latency_seconds: { from: 'metric', name: 'WriteLatency', stat: 'Maximum' },
    // Already rates. The two maxima may fall at different moments, so this errs high.
    network_bytes_per_second: {
      from: 'pair',
      names: ['NetworkReceiveThroughput', 'NetworkTransmitThroughput'],
      stat: 'Maximum',
      math: (a, b) => `${a}+${b}`,
    },
  },
  ebs: {
    volume_iops: { from: 'pair', names: ['VolumeReadOps', 'VolumeWriteOps'], stat: 'Sum', math: perSecond },
    volume_throughput_mibps: {
      from: 'pair',
      names: ['VolumeReadBytes', 'VolumeWriteBytes'],
      stat: 'Sum',
      math: (a, b) => `${perSecond(a, b)}/1048576`,
    },
  },
};

export class AwsCloud implements Cloud {
  private readonly fallbackRegion: string;
  private readonly cloudwatch: (region: string) => CloudWatchClient;
  private readonly ec2: (region: string) => EC2Client;
  private readonly rds: (region: string) => RDSClient;

  constructor(config: { fallbackRegion: string }, factories: Partial<AwsClientFactories> = {}) {
    this.fallbackRegion = config.fallbackRegion;
    this.cloudwatch = perRegion(factories.cloudwatch ?? ((region) => new CloudWatchClient({ region })));
    this.ec2 = perRegion(factories.ec2 ?? ((region) => new EC2Client({ region })));
    this.rds = perRegion(factories.rds ?? ((region) => new RDSClient({ region })));
  }

  async metrics(
    resource: ManagedResource,
    names: readonly MetricName[],
    range: TimeRange,
    periodSeconds: number,
  ): Promise<Series[]> {
    if (!Number.isInteger(periodSeconds) || periodSeconds < 60 || periodSeconds % 60 !== 0)
      throw new Error(`Metric period must be a positive multiple of 60 seconds, got ${periodSeconds}`);

    // Whole periods only: a period cut by either end of the range would report a misleadingly low rate.
    const periodMs = periodSeconds * 1000;
    const start = Math.ceil(range.from / periodMs) * periodMs;
    const end = Math.floor(range.to / periodMs) * periodMs;
    if (start >= end) return [];

    const client = this.cloudwatch(this.region(resource));
    const wanted = [...new Set(names)];
    const groups = await this.queryGroups(client, resource, wanted, periodSeconds);
    const values = await fetchGroups(client, groups, start, end);

    return wanted.flatMap((metric) => {
      const byTime = values.get(metric);
      if (!byTime?.size) return [];
      const points: DataPoint[] = [...byTime].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
      return [{ metric, periodSeconds, points }];
    });
  }

  async liveAttributes(resource: ManagedResource): Promise<Record<string, string | number> | null> {
    switch (resource.kind) {
      case 'ec2': {
        const instance = await this.instance(resource);
        return instance && defined({ instance_type: instance.InstanceType });
      }
      case 'rds': {
        // A pending resize sits in PendingModifiedValues; DBInstanceClass stays at what is really running.
        const db = await this.database(resource);
        return db && defined({ instance_class: db.DBInstanceClass });
      }
      case 'ebs': {
        const volume = await this.volume(resource);
        return volume && defined({ type: volume.VolumeType, iops: volume.Iops, throughput: volume.Throughput });
      }
    }
  }

  async tags(resource: ManagedResource): Promise<Record<string, string>> {
    const list =
      resource.kind === 'ec2'
        ? (await this.instance(resource))?.Tags
        : resource.kind === 'rds'
          ? (await this.database(resource))?.TagList
          : (await this.volume(resource))?.Tags;
    return Object.fromEntries((list ?? []).flatMap((t) => (t.Key === undefined ? [] : [[t.Key, t.Value ?? '']])));
  }

  private region(resource: ManagedResource): string {
    return resource.region || this.fallbackRegion;
  }

  private async instance(resource: ManagedResource): Promise<Instance | null> {
    const out = await nullIfMissing('InvalidInstanceID.NotFound', () =>
      this.ec2(this.region(resource)).send(new DescribeInstancesCommand({ InstanceIds: [resource.id] })),
    );
    const found = out?.Reservations?.flatMap((r) => r.Instances ?? []).find((i) => i.InstanceId === resource.id);
    // Terminated instances stay visible for about an hour.
    return !found || found.State?.Name === 'terminated' || found.State?.Name === 'shutting-down' ? null : found;
  }

  private async volume(resource: ManagedResource): Promise<Volume | null> {
    const out = await nullIfMissing('InvalidVolume.NotFound', () =>
      this.ec2(this.region(resource)).send(new DescribeVolumesCommand({ VolumeIds: [resource.id] })),
    );
    const found = out?.Volumes?.find((v) => v.VolumeId === resource.id);
    return !found || found.State === 'deleting' || found.State === 'deleted' ? null : found;
  }

  private async database(resource: ManagedResource): Promise<DBInstance | null> {
    const id = databaseName(resource);
    const out = await nullIfMissing('DBInstanceNotFoundFault', () =>
      this.rds(this.region(resource)).send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: id })),
    );
    return out?.DBInstances?.[0] ?? null;
  }

  private async queryGroups(
    client: CloudWatchClient,
    resource: ManagedResource,
    names: readonly MetricName[],
    period: number,
  ): Promise<QueryGroup[]> {
    const namespace = NAMESPACE[resource.kind];
    const dimensions = [dimension(resource)];
    const groups: QueryGroup[] = [];

    for (const metric of names) {
      const spec = METRIC_SPECS[resource.kind][metric];
      if (!spec) continue;
      const id = `q${groups.length}`;
      const query = (queryId: string, name: string, stat: Stat, hidden = false): MetricDataQuery => ({
        Id: queryId,
        ReturnData: !hidden,
        MetricStat: {
          Metric: { Namespace: namespace, MetricName: name, Dimensions: dimensions },
          Period: period,
          Stat: stat,
        },
      });

      if (spec.from === 'metric') {
        groups.push({ metric, resultId: id, queries: [query(id, spec.name, spec.stat)] });
      } else if (spec.from === 'pair') {
        const [a, b] = [`${id}a`, `${id}b`];
        groups.push({
          metric,
          resultId: id,
          queries: [
            query(a, spec.names[0], spec.stat, true),
            query(b, spec.names[1], spec.stat, true),
            { Id: id, Expression: spec.math(a, b), ReturnData: true },
          ],
        });
      } else {
        for (const found of await agentMetrics(client, resource.id, spec.names)) {
          const agentId = `q${groups.length}`;
          groups.push({
            metric,
            resultId: agentId,
            queries: [
              { Id: agentId, ReturnData: true, MetricStat: { Metric: found, Period: period, Stat: 'Maximum' } },
            ],
          });
        }
      }
    }
    return groups;
  }
}

/**
 * The agent adds dimensions of its own choosing, and a metric can only be read by its exact dimension set. The usual
 * config includes InstanceType, so one instance has several sets after a resize and all of them are needed.
 */
async function agentMetrics(client: CloudWatchClient, instanceId: string, names: readonly string[]) {
  const found: { Namespace: string; MetricName: string; Dimensions: Dimension[] }[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListMetricsCommand({
        Namespace: 'CWAgent',
        Dimensions: [{ Name: 'InstanceId', Value: instanceId }],
        ...(token && { NextToken: token }),
      }),
    );
    for (const m of page.Metrics ?? []) {
      if (m.MetricName && names.includes(m.MetricName))
        found.push({ Namespace: 'CWAgent', MetricName: m.MetricName, Dimensions: m.Dimensions ?? [] });
    }
    token = page.NextToken;
  } while (token);
  return found;
}

async function fetchGroups(
  client: CloudWatchClient,
  groups: readonly QueryGroup[],
  start: number,
  end: number,
): Promise<Map<MetricName, Map<number, number>>> {
  const metricOf = new Map(groups.map((g) => [g.resultId, g.metric]));
  const values = new Map<MetricName, Map<number, number>>();

  for (const queries of batches(groups)) {
    let token: string | undefined;
    do {
      const page = await client.send(
        new GetMetricDataCommand({
          MetricDataQueries: queries,
          StartTime: new Date(start),
          EndTime: new Date(end),
          ScanBy: 'TimestampAscending',
          ...(token && { NextToken: token }),
        }),
      );
      for (const result of page.MetricDataResults ?? []) {
        const metric = metricOf.get(result.Id ?? '');
        if (!metric) continue;
        // Reading a failed query as "no data" would hide an outage or a missing permission.
        if (result.StatusCode === 'InternalError' || result.StatusCode === 'Forbidden')
          throw new Error(`CloudWatch could not return ${metric}: ${result.StatusCode}`);
        const byTime = values.get(metric) ?? new Map<number, number>();
        values.set(metric, byTime);
        const worse = metric === 'freeable_memory_bytes' ? Math.min : Math.max;
        result.Timestamps?.forEach((time, i) => {
          const v = result.Values?.[i];
          if (v === undefined) return;
          const t = time.getTime();
          const seen = byTime.get(t);
          byTime.set(t, seen === undefined ? v : worse(seen, v));
        });
      }
      token = page.NextToken;
    } while (token);
  }
  return values;
}

function batches(groups: readonly QueryGroup[]): MetricDataQuery[][] {
  const out: MetricDataQuery[][] = [];
  for (const { queries } of groups) {
    const last = out.at(-1);
    if (last && last.length + queries.length <= MAX_QUERIES) last.push(...queries);
    else out.push([...queries]);
  }
  return out;
}

function dimension(resource: ManagedResource): Dimension {
  switch (resource.kind) {
    case 'ec2':
      return { Name: 'InstanceId', Value: resource.id };
    case 'rds':
      return { Name: 'DBInstanceIdentifier', Value: databaseName(resource) };
    case 'ebs':
      return { Name: 'VolumeId', Value: resource.id };
  }
}

/** Since provider v5 the state id is the DbiResourceId, which neither CloudWatch nor DescribeDBInstances accepts. */
function databaseName(resource: ManagedResource): string {
  const name = resource.attributes['identifier'];
  if (typeof name === 'string' && name) return name;
  // Real names are lower case. Looking this up as one would report a live database as deleted.
  if (/^db-[A-Z0-9]+$/.test(resource.id))
    throw new Error(`${resource.address}: state has a resource id but no identifier attribute`);
  return resource.id;
}

function perRegion<T>(create: (region: string) => T): (region: string) => T {
  const cache = new Map<string, T>();
  return (region) => {
    const client = cache.get(region) ?? create(region);
    cache.set(region, client);
    return client;
  };
}

async function nullIfMissing<T>(errorName: string, call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof Error && error.name === errorName) return null;
    throw error;
  }
}

function defined(values: Record<string, string | number | undefined>): Record<string, string | number> {
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string | number] => entry[1] !== undefined),
  );
}
