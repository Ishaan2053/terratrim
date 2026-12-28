import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ManagedResource, MetricName, Series } from '../../src/core/types.js';
import type { SimWorld } from '../../src/sim/world.js';

interface MetricStat {
  Metric: { Namespace: string; MetricName: string; Dimensions: { Name: string; Value: string }[] };
  Period: number;
  Stat: string;
}
interface Query {
  Id: string;
  ReturnData?: boolean;
  MetricStat?: MetricStat;
  Expression?: string;
}

/** CloudWatch name -> our metric, and how to turn our per-second value back into what CloudWatch stores. */
const RAW: Record<string, { metric: MetricName; stat: string; from: (v: number, period: number) => number }> = {
  'AWS/EC2 CPUUtilization': { metric: 'cpu_percent', stat: 'Maximum', from: (v) => v },
  'AWS/EC2 StatusCheckFailed': { metric: 'status_check_failed', stat: 'Maximum', from: (v) => v },
  'AWS/EC2 NetworkIn': { metric: 'network_bytes_per_second', stat: 'Sum', from: (v, p) => v * p * 0.25 },
  'AWS/EC2 NetworkOut': { metric: 'network_bytes_per_second', stat: 'Sum', from: (v, p) => v * p * 0.75 },
  'CWAgent mem_used_percent': { metric: 'memory_used_percent', stat: 'Maximum', from: (v) => v },
  'AWS/RDS CPUUtilization': { metric: 'cpu_percent', stat: 'Maximum', from: (v) => v },
  'AWS/RDS FreeableMemory': { metric: 'freeable_memory_bytes', stat: 'Minimum', from: (v) => v },
  'AWS/RDS DatabaseConnections': { metric: 'db_connections', stat: 'Maximum', from: (v) => v },
  'AWS/RDS ReadLatency': { metric: 'read_latency_seconds', stat: 'Maximum', from: (v) => v },
  'AWS/RDS WriteLatency': { metric: 'write_latency_seconds', stat: 'Maximum', from: (v) => v },
  'AWS/EBS VolumeAvgIOPS': { metric: 'volume_peak_iops', stat: 'Maximum', from: (v) => v },
  'AWS/EBS VolumeAvgThroughput': { metric: 'volume_peak_throughput_mibps', stat: 'Maximum', from: (v) => v * 1024 },
  'AWS/EBS VolumeReadOps': { metric: 'volume_iops', stat: 'Sum', from: (v, p) => v * p * 0.5 },
  'AWS/EBS VolumeWriteOps': { metric: 'volume_iops', stat: 'Sum', from: (v, p) => v * p * 0.5 },
  'AWS/EBS VolumeReadBytes': { metric: 'volume_throughput_mibps', stat: 'Sum', from: (v, p) => v * p * 2 ** 19 },
  'AWS/EBS VolumeWriteBytes': { metric: 'volume_throughput_mibps', stat: 'Sum', from: (v, p) => v * p * 2 ** 19 },
};

/**
 * The simulated account behind the real AWS wire formats, so that the unmodified SDK can talk to it. Knows only the read
 * calls we use, and answers anything else with an error.
 */
export class FakeAws {
  private readonly server: Server;
  /** How often each call was made. */
  readonly calls = new Map<string, number>();

  constructor(
    private readonly world: SimWorld,
    private readonly objects: Record<string, string>,
  ) {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const target = String(request.headers['x-amz-target'] ?? '');
        this.answer(request.method ?? '', request.url ?? '', target, Buffer.concat(chunks).toString('utf8')).then(
          ({ type, body }) => response.writeHead(200, { 'content-type': type }).end(body),
          (error: unknown) => response.writeHead(400, { 'content-type': 'text/plain' }).end(String(error)),
        );
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  private count(action: string): void {
    this.calls.set(action, (this.calls.get(action) ?? 0) + 1);
  }

  private async answer(
    method: string,
    url: string,
    target: string,
    body: string,
  ): Promise<{ type: string; body: string }> {
    const xml = (text: string) => ({ type: 'text/xml', body: text });
    if (method === 'GET') {
      this.count('GetObject');
      const content = this.objects[decodeURIComponent(url.split('?')[0]!)];
      if (content === undefined) throw new Error(`no object at ${url}`);
      return { type: 'application/octet-stream', body: content };
    }
    if (target) {
      const action = target.split('.')[1]!;
      this.count(action);
      const input = JSON.parse(body);
      const output = action === 'ListMetrics' ? await this.listMetrics(input) : await this.getMetricData(action, input);
      return { type: 'application/x-amz-json-1.0', body: JSON.stringify(output) };
    }
    const form = new URLSearchParams(body);
    const action = form.get('Action')!;
    this.count(action);
    if (action === 'DescribeInstances') {
      const { live, tags, id, sizedAt } = await this.describe(form.get('InstanceId.1')!);
      return xml(
        `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceId>${id}</instanceId><instanceType>${live['instance_type']}</instanceType><launchTime>${sizedAt ?? '2020-01-01T00:00:00.000Z'}</launchTime><instanceState><code>16</code><name>running</name></instanceState><tagSet>${tags}</tagSet></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
      );
    }
    if (action === 'DescribeVolumes') {
      const { live, tags, id } = await this.describe(form.get('VolumeId.1')!);
      return xml(
        `<DescribeVolumesResponse><volumeSet><item><volumeId>${id}</volumeId><volumeType>${live['type']}</volumeType><iops>${live['iops']}</iops><status>in-use</status><tagSet>${tags}</tagSet></item></volumeSet></DescribeVolumesResponse>`,
      );
    }
    if (action === 'DescribeVolumesModifications') {
      const { id, sizedAt } = await this.describe(form.get('Filter.1.Value.1')!);
      const modification = `<item><volumeId>${id}</volumeId><modificationState>completed</modificationState><endTime>${sizedAt}</endTime></item>`;
      return xml(
        `<DescribeVolumesModificationsResponse><volumeModificationSet>${sizedAt ? modification : ''}</volumeModificationSet></DescribeVolumesModificationsResponse>`,
      );
    }
    if (action === 'DescribeDBInstances') {
      const { live, id } = await this.describe(form.get('DBInstanceIdentifier')!);
      return xml(
        `<DescribeDBInstancesResponse><DescribeDBInstancesResult><DBInstances><DBInstance><DBInstanceIdentifier>${id}</DBInstanceIdentifier><DBInstanceClass>${live['instance_class']}</DBInstanceClass></DBInstance></DBInstances></DescribeDBInstancesResult></DescribeDBInstancesResponse>`,
      );
    }
    if (action === 'DescribeEvents') {
      const { id, sizedAt } = await this.describe(form.get('SourceIdentifier')!);
      const event = `<Event><SourceIdentifier>${id}</SourceIdentifier><SourceType>db-instance</SourceType><Message>Finished applying modification to DB instance class</Message><Date>${sizedAt}</Date></Event>`;
      return xml(
        `<DescribeEventsResponse><DescribeEventsResult><Events>${sizedAt ? event : ''}</Events></DescribeEventsResult></DescribeEventsResponse>`,
      );
    }
    throw new Error(`unexpected action ${action}`);
  }

  private find(id: string | undefined): ManagedResource {
    const found = this.world.terraform.resources().find((resource) => resource.id === id);
    if (!found) throw new Error(`unknown resource ${id}`);
    return found;
  }

  private async describe(id: string) {
    const resource = this.find(id);
    const live = await this.world.account.cloud.liveAttributes(resource);
    const tags = Object.entries(await this.world.account.cloud.tags(resource))
      .map(([key, value]) => `<item><key>${key}</key><value>${value}</value></item>`)
      .join('');
    const { changedAt } = await this.world.account.cloud.sizeHistory(resource, { from: 0, to: 0 }, 3600);
    return { id, live: live ?? {}, tags, sizedAt: changedAt === null ? null : new Date(changedAt).toISOString() };
  }

  private async listMetrics(input: { Dimensions: { Value: string }[] }) {
    const id = input.Dimensions[0]!.Value;
    const to = this.world.clock.now();
    const range = { from: to - 86_400_000, to };
    const found = await this.world.account.cloud.metrics(this.find(id), ['memory_used_percent'], range, 3600);
    const Dimensions = [{ Name: 'InstanceId', Value: id }];
    return {
      Metrics: found.length > 0 ? [{ Namespace: 'CWAgent', MetricName: 'mem_used_percent', Dimensions }] : [],
    };
  }

  private async getMetricData(
    action: string,
    input: { MetricDataQueries: Query[]; StartTime: number; EndTime: number },
  ) {
    if (action !== 'GetMetricData') throw new Error(`unexpected action ${action}`);
    const range = { from: input.StartTime * 1000, to: input.EndTime * 1000 };
    const raw = new Map<
      string,
      { period: number; series: Series | undefined; from: (v: number, p: number) => number }
    >();
    for (const { Id, MetricStat } of input.MetricDataQueries) {
      if (!MetricStat) continue;
      const { Metric, Period, Stat } = MetricStat;
      const known = RAW[`${Metric.Namespace} ${Metric.MetricName}`];
      if (!known || known.stat !== Stat) throw new Error(`unexpected metric ${Metric.MetricName} ${Stat}`);
      const resource = this.find(Metric.Dimensions[0]!.Value);
      const [series] = await this.world.account.cloud.metrics(resource, [known.metric], range, Period);
      raw.set(Id, { period: Period, series, from: known.from });
    }
    const rawValue = (id: string, i: number) => {
      const { series, from, period } = raw.get(id)!;
      return from(series!.points[i]!.v, period);
    };
    const results = input.MetricDataQueries.filter(({ ReturnData }) => ReturnData !== false).map((query) => {
      const source = query.Expression ? /q\d+a/.exec(query.Expression)![0] : query.Id;
      const points = raw.get(source)?.series?.points ?? [];
      return {
        Id: query.Id,
        StatusCode: 'Complete',
        Timestamps: points.map(({ t }) => t / 1000),
        Values: points.map((_, i) =>
          query.Expression
            ? calculate(query.Expression, (id) => rawValue(id, i), raw.get(source)!.period)
            : rawValue(query.Id, i),
        ),
      };
    });
    return { MetricDataResults: results };
  }
}

/** The four operations and PERIOD(), which is all we ask of CloudWatch metric math. */
function calculate(expression: string, value: (id: string) => number, period: number): number {
  const tokens = expression.replace(/PERIOD\(\w+\)/g, String(period)).match(/q\d+[ab]|[\d.]+|[-+*/()]/g) ?? [];
  let at = 0;
  const atom = (): number => {
    const token = tokens[at++]!;
    if (token !== '(') return /^q/.test(token) ? value(token) : Number(token);
    const inner = sum();
    at++;
    return inner;
  };
  const product = (): number => {
    let total = atom();
    while (tokens[at] === '*' || tokens[at] === '/') total = tokens[at++] === '*' ? total * atom() : total / atom();
    return total;
  };
  const sum = (): number => {
    let total = product();
    while (tokens[at] === '+' || tokens[at] === '-')
      total = tokens[at++] === '+' ? total + product() : total - product();
    return total;
  };
  return sum();
}
