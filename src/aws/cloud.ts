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
  DescribeVolumesModificationsCommand,
  EC2Client,
  type Instance,
  type Volume,
} from '@aws-sdk/client-ec2';
import {
  type DBInstance,
  DescribeDBInstancesCommand,
  DescribeEventsCommand,
  type Event,
  RDSClient,
} from '@aws-sdk/client-rds';
import type { Cloud, SizeHistory } from '../core/ports.js';
import { DAY_MS, MINUTE_MS } from '../core/time.js';
import type { DataPoint, ManagedResource, MetricName, ResourceKind, Series, TimeRange } from '../core/types.js';
import { clientOptions } from './client-options.js';

export interface AwsClientFactories {
  cloudwatch(region: string): CloudWatchClient;
  ec2(region: string): EC2Client;
  rds(region: string): RDSClient;
}

type Stat = 'Maximum' | 'Minimum' | 'Sum';
type MetricSpec =
  | { from: 'metric'; name: string; stat: Stat; math?: (a: string) => string }
  /** Adds an in/out or read/write pair. In both, `math` turns `a` and `b` into the final unit. */
  | { from: 'pair'; names: [string, string]; stat: Stat; math: (a: string, b: string) => string }
  | { from: 'agent'; name: string };

interface AgentMetric {
  Namespace: string;
  MetricName: string;
  Dimensions: Dimension[];
}

/** Queries that must travel in one request, because an expression can only refer to ids beside it. */
interface QueryGroup {
  metric: MetricName;
  resultId: string;
  queries: MetricDataQuery[];
}

const MAX_QUERIES = 500;
/** RDS keeps events for 14 days, and CloudWatch lists only metrics that had data in the last two weeks. */
const MEMORY_OF_AWS_MS = 14 * DAY_MS;
const CLASS_CHANGE = /applying modification to .*instance class/i;
const NAMESPACE: Record<ResourceKind, string> = { ec2: 'AWS/EC2', rds: 'AWS/RDS', ebs: 'AWS/EBS' };

// Counters only have a meaningful Sum, so these rates are averages over the period, not its worst moment. They
// understate bursts shorter than the period; callers need headroom to allow for that.
const perSecond = (a: string, b: string): string => `(${a}+${b})/PERIOD(${a})`;

const METRIC_SPECS: Record<ResourceKind, Partial<Record<MetricName, MetricSpec>>> = {
  ec2: {
    cpu_percent: { from: 'metric', name: 'CPUUtilization', stat: 'Maximum' },
    // Linux only. The Windows counter "% Committed Bytes In Use" is a share of RAM and page file together, so it says
    // nothing about how much RAM is needed.
    memory_used_percent: { from: 'agent', name: 'mem_used_percent' },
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
    // Averages over one minute. The maximum is the busiest minute of the period, which the sums above cannot show.
    volume_peak_iops: { from: 'metric', name: 'VolumeAvgIOPS', stat: 'Maximum' },
    volume_peak_throughput_mibps: {
      from: 'metric',
      name: 'VolumeAvgThroughput',
      stat: 'Maximum',
      math: (kib) => `${kib}/1024`,
    },
  },
};

export class AwsCloud implements Cloud {
  private readonly fallbackRegion: string;
  private readonly cloudwatch: (region: string) => CloudWatchClient;
  private readonly ec2: (region: string) => EC2Client;
  private readonly rds: (region: string) => RDSClient;
  private readonly reading = new Map<string, Promise<unknown>>();

  constructor(config: { fallbackRegion: string }, factories: Partial<AwsClientFactories> = {}) {
    this.fallbackRegion = config.fallbackRegion;
    this.cloudwatch = perRegion(factories.cloudwatch ?? ((region) => new CloudWatchClient(clientOptions(region))));
    this.ec2 = perRegion(factories.ec2 ?? ((region) => new EC2Client(clientOptions(region))));
    this.rds = perRegion(factories.rds ?? ((region) => new RDSClient(clientOptions(region))));
  }

  async metrics(
    resource: ManagedResource,
    names: readonly MetricName[],
    range: TimeRange,
    periodSeconds: number,
  ): Promise<Series[]> {
    if (!Number.isInteger(periodSeconds) || periodSeconds < 60 || periodSeconds % 60 !== 0)
      throw new Error(`Metric period must be a positive multiple of 60 seconds, got ${periodSeconds}`);

    const { start, end } = wholePeriods(range, periodSeconds);
    if (start >= end) return [];

    const client = this.cloudwatch(this.region(resource));
    const wanted = [...new Set(names)];
    const groups = await this.queryGroups(client, resource, wanted, periodSeconds);
    const values = await fetchGroups(client, groups, start, end);

    return wanted.flatMap((metric) => {
      const points = values.get(metric);
      return points?.length ? [{ metric, periodSeconds, points }] : [];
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

  async sizeHistory(resource: ManagedResource, range: TimeRange, periodSeconds: number): Promise<SizeHistory> {
    switch (resource.kind) {
      case 'ec2':
        return this.instanceHistory(resource, range, periodSeconds);
      case 'rds':
        return this.databaseHistory(resource, range);
      case 'ebs':
        return this.volumeHistory(resource, range);
    }
  }

  /**
   * EC2 does not record resizes. One needs a stop and a start, which sets a new launch time, but so does an ordinary restart. The
   * agent tells them apart if it reports InstanceType. A reboot does not touch the launch time.
   */
  private async instanceHistory(resource: ManagedResource, range: TimeRange, period: number): Promise<SizeHistory> {
    const instance = await this.instance(resource);
    const launchedAt = instance?.LaunchTime?.getTime() ?? range.to;
    if (launchedAt <= range.from) return { changedAt: null, knownFrom: range.from };

    const client = this.cloudwatch(this.region(resource));
    const { start, end } = wholePeriods(range, period);
    const current: QueryGroup[] = [];
    const other: QueryGroup[] = [];
    for (const [i, metric] of (await agentMetrics(client, resource.id, 'mem_used_percent')).entries()) {
      const type = metric.Dimensions.find(({ Name }) => Name === 'InstanceType')?.Value;
      if (type)
        (type === instance?.InstanceType ? current : other).push(
          agentQuery('memory_used_percent', `q${i}`, metric, period),
        );
    }
    const times = async (groups: QueryGroup[]) =>
      ((await fetchGroups(client, groups, start, end)).get('memory_used_percent') ?? []).map(({ t }) => t);
    const [now, before] = await Promise.all([times(current), times(other)]);
    const lastBefore = before.at(-1);
    if (lastBefore !== undefined) {
      const changedAt = Math.min(launchedAt, now.find((t) => t > lastBefore) ?? launchedAt);
      return { changedAt, knownFrom: changedAt };
    }

    // CloudWatch no longer lists a size that was left more than two weeks ago. All that remains of it is a gap.
    const periodMs = period * 1000;
    let knownFrom = range.from;
    let previous = start - periodMs;
    for (const t of [...now, end]) {
      if (t - previous > 2 * periodMs && previous < range.to - MEMORY_OF_AWS_MS) knownFrom = t;
      previous = t;
    }
    return { changedAt: null, knownFrom: Math.min(launchedAt, knownFrom) };
  }

  private async databaseHistory(resource: ManagedResource, range: TimeRange): Promise<SizeHistory> {
    const [db, events] = await Promise.all([this.database(resource), this.databaseEvents(resource)]);
    // Metrics belong to the name, which a restored or switched-over database can have taken from another one.
    const times = [
      db?.InstanceCreateTime,
      ...events.filter((e) => CLASS_CHANGE.test(e.Message ?? '')).map((e) => e.Date),
    ]
      .flatMap((time) => (time ? [time.getTime()] : []))
      .filter((time) => time > range.from);
    return {
      changedAt: times.length > 0 ? Math.max(...times) : null,
      knownFrom: Math.max(range.from, range.to - MEMORY_OF_AWS_MS),
    };
  }

  /**
   * IOPS and throughput are absolute, so a peak from before the last modification still counts against a change. But it may
   * have been the old limit and not the demand, so it supports none.
   */
  private async volumeHistory(resource: ManagedResource, range: TimeRange): Promise<SizeHistory> {
    const { VolumesModifications: [last] = [] } = await this.ec2(this.region(resource)).send(
      // As a filter, because naming the volume is an error if it was never modified.
      new DescribeVolumesModificationsCommand({ Filters: [{ Name: 'volume-id', Values: [resource.id] }] }),
    );
    // AWS tells only the last one. Until it ends, the volume may still run at the old performance.
    const modifiedAt = last ? (last.EndTime?.getTime() ?? range.to) : range.from;
    return { changedAt: null, knownFrom: Math.max(range.from, modifiedAt) };
  }

  private async databaseEvents(resource: ManagedResource): Promise<Event[]> {
    const client = this.rds(this.region(resource));
    const found: Event[] = [];
    let marker: string | undefined;
    do {
      const page = await client.send(
        new DescribeEventsCommand({
          SourceIdentifier: databaseName(resource),
          SourceType: 'db-instance',
          EventCategories: ['configuration change'],
          Duration: MEMORY_OF_AWS_MS / MINUTE_MS,
          ...(marker && { Marker: marker }),
        }),
      );
      found.push(...(page.Events ?? []));
      marker = page.Marker;
    } while (marker);
    return found;
  }

  /** History and tags come from the same description, so whoever asks for both at once causes one request. */
  private shared<T>(key: string, read: () => Promise<T>): Promise<T> {
    const known = this.reading.get(key) as Promise<T> | undefined;
    if (known) return known;
    const reading = read().finally(() => this.reading.delete(key));
    this.reading.set(key, reading);
    return reading;
  }

  private region(resource: ManagedResource): string {
    return resource.region || this.fallbackRegion;
  }

  private async instance(resource: ManagedResource): Promise<Instance | null> {
    const region = this.region(resource);
    const out = await this.shared(`${region} ${resource.id}`, () =>
      nullIfMissing('InvalidInstanceID.NotFound', () =>
        this.ec2(region).send(new DescribeInstancesCommand({ InstanceIds: [resource.id] })),
      ),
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
    const region = this.region(resource);
    const out = await this.shared(`${region} database ${id}`, () =>
      nullIfMissing('DBInstanceNotFoundFault', () =>
        this.rds(region).send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: id })),
      ),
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

      if (spec.from === 'metric' && spec.math) {
        const a = `${id}a`;
        const queries = [query(a, spec.name, spec.stat, true), { Id: id, Expression: spec.math(a), ReturnData: true }];
        groups.push({ metric, resultId: id, queries });
      } else if (spec.from === 'metric') {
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
        for (const found of await agentMetrics(client, resource.id, spec.name)) {
          groups.push(agentQuery(metric, `q${groups.length}`, found, period));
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
async function agentMetrics(client: CloudWatchClient, instanceId: string, name: string): Promise<AgentMetric[]> {
  const found: AgentMetric[] = [];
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
      if (m.MetricName === name) found.push({ Namespace: 'CWAgent', MetricName: name, Dimensions: m.Dimensions ?? [] });
    }
    token = page.NextToken;
  } while (token);
  return found;
}

function agentQuery(metric: MetricName, id: string, found: AgentMetric, period: number): QueryGroup {
  const query = { Id: id, ReturnData: true, MetricStat: { Metric: found, Period: period, Stat: 'Maximum' } };
  return { metric, resultId: id, queries: [query] };
}

/** A period cut by either end of the range would report a misleadingly low rate. */
function wholePeriods(range: TimeRange, periodSeconds: number): { start: number; end: number } {
  const periodMs = periodSeconds * 1000;
  return {
    start: Math.ceil(range.from / periodMs) * periodMs,
    end: Math.floor(range.to / periodMs) * periodMs,
  };
}

async function fetchGroups(
  client: CloudWatchClient,
  groups: readonly QueryGroup[],
  start: number,
  end: number,
): Promise<Map<MetricName, DataPoint[]>> {
  const metricOf = new Map(groups.map((g) => [g.resultId, g.metric]));
  const values = new Map<MetricName, DataPoint[]>();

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
        const points = values.get(metric) ?? [];
        values.set(metric, points);
        result.Timestamps?.forEach((time, i) => {
          const v = result.Values?.[i];
          if (v !== undefined) points.push({ t: time.getTime(), v });
        });
      }
      token = page.NextToken;
    } while (token);
  }
  for (const [metric, points] of values) values.set(metric, inOrder(points, metric));
  return values;
}

/** By time, with the worse of two values for the same moment. */
function inOrder(points: DataPoint[], metric: MetricName): DataPoint[] {
  const worse = metric === 'freeable_memory_bytes' ? Math.min : Math.max;
  const merged: DataPoint[] = [];
  for (const point of points.sort((a, b) => a.t - b.t)) {
    const last = merged.at(-1);
    if (last?.t === point.t) last.v = worse(last.v, point.v);
    else merged.push(point);
  }
  return merged;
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
