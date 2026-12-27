import { METRICS } from '../../src/analysis/evaluate.js';
import { ChangeEngine, type EngineConfig, type EngineEvent, type EngineSteps } from '../../src/change/engine.js';
import type { EngineStore } from '../../src/change/store.js';
import type { Catalog, Clock, Cloud, Forge, OpenPullRequest, PullRequest, StateSource } from '../../src/core/ports.js';
import type { FileSet, ManagedResource, MetricName, Refusal, Series, SourceEdit } from '../../src/core/types.js';

export const HOUR = 3_600_000;
export const START = Date.UTC(2026, 0, 31);
const BIG = 'm5.xlarge';
const SMALL = 'm5.large';

interface Machine {
  id: string;
  type: string;
  saving: number;
}

/** Everything outside the process: AWS, Terraform state, the repository and the people using them. */
export class World {
  now = START;
  machines = new Map<string, Machine>();
  commits: { id: string; files: FileSet }[] = [];
  prs: (PullRequest & { request: OpenPullRequest })[] = [];
  /** CPU of a machine once it runs at the small size. */
  smallCpu = 40;
  metricsFail = new Set<string>();
  /** Applied to every forge call, so concurrent engines really interleave. */
  pause: () => Promise<void> = async () => {};

  constructor(machines: Record<string, number> = { web: 70 }) {
    for (const [name, saving] of Object.entries(machines)) {
      this.machines.set(name, { id: `i-${name}`, type: BIG, saving });
    }
    this.commit({ 'main.tf': Object.keys(machines).map(block).join('\n') });
  }

  get head(): { id: string; files: FileSet } {
    return this.commits.at(-1)!;
  }

  commit(changes: Record<string, string>): void {
    const files = new Map([...(this.commits.at(-1)?.files ?? []), ...Object.entries(changes)]);
    this.commits.push({ id: `commit-${this.commits.length}`, files });
  }

  edit(from: string, to: string): void {
    const text = this.head.files.get('main.tf')!;
    if (!text.includes(from)) throw new Error(`main.tf has no ${from}`);
    this.commit({ 'main.tf': text.replace(from, () => to) });
  }

  merge(number: number): void {
    const pr = this.prs[number - 1]!;
    this.commit(Object.fromEntries(pr.request.files));
    pr.state = 'merged';
    pr.mergeCommit = this.head.id;
  }

  close(number: number): void {
    this.prs[number - 1]!.state = 'closed';
  }

  /** `terraform apply`: live values follow the source. */
  apply(): void {
    for (const [name, machine] of this.machines)
      machine.type = sourceType(this.head.files, name)?.value ?? machine.type;
  }

  readonly clock: Clock = { now: () => this.now };

  readonly forge: Forge = {
    headCommit: async () => {
      await this.pause();
      return this.head.id;
    },
    readFiles: async (commit) => {
      await this.pause();
      return this.commits.find(({ id }) => id === commit)!.files;
    },
    ensurePullRequest: async (request) => {
      await this.pause();
      const existing = this.prs.find((pr) => pr.request.branch === request.branch);
      if (existing) return view(existing);
      const number = this.prs.length + 1;
      const pr = { number, url: `https://example.test/${number}`, state: 'open' as const, mergeCommit: null, request };
      this.prs.push(pr);
      return view(pr);
    },
    getPullRequest: async (number) => {
      await this.pause();
      return view(this.prs[number - 1]!);
    },
  };

  readonly cloud: Cloud = {
    tags: async () => ({}),
    liveAttributes: async (resource) => {
      const machine = [...this.machines.values()].find(({ id }) => id === resource.id);
      return machine ? { instance_type: machine.type } : null;
    },
    metrics: async (resource, names, range, periodSeconds) => {
      if (this.metricsFail.has(resource.name)) throw new Error('Throttled');
      const small = this.machines.get(resource.name)?.type === SMALL;
      const values: Partial<Record<MetricName, number>> = {
        cpu_percent: small ? this.smallCpu : 20,
        memory_used_percent: small ? 50 : 25,
        network_bytes_per_second: 1000,
        status_check_failed: 0,
      };
      const step = periodSeconds * 1000;
      const times: number[] = [];
      for (let t = Math.ceil(range.from / step) * step; t < range.to; t += step) times.push(t);
      return names.flatMap((metric): Series[] => {
        const v = values[metric];
        return v === undefined ? [] : [{ metric, periodSeconds, points: times.map((t) => ({ t, v })) }];
      });
    },
  };

  /** Terraform state, format version 4. */
  readonly stateSource: StateSource = {
    load: async () => [
      {
        version: 4,
        terraform_version: '1.9.0',
        serial: 1,
        lineage: 'test',
        outputs: {},
        resources: [...this.machines].map(([name, machine]) => ({
          mode: 'managed',
          type: 'aws_instance',
          name,
          provider: 'provider["registry.terraform.io/hashicorp/aws"]',
          instances: [
            {
              schema_version: 1,
              attributes: {
                id: machine.id,
                arn: `arn:aws:ec2:us-east-1:123456789012:instance/${machine.id}`,
                availability_zone: 'us-east-1a',
                instance_type: machine.type,
                tenancy: 'default',
                user_data: 'hunter2',
              },
            },
          ],
        })),
      },
    ],
  };

  /** Simple stand-ins for tracing and rules, so these tests are about the workflow only. */
  readonly simpleSteps: Partial<EngineSteps> = {
    parseState: () =>
      [...this.machines].map(
        ([name, machine]): ManagedResource => ({
          address: `aws_instance.${name}`,
          modulePath: [],
          type: 'aws_instance',
          name,
          kind: 'ec2',
          id: machine.id,
          region: 'us-east-1',
          attributes: { instance_type: machine.type, user_data: 'hunter2' },
        }),
      ),
    evaluate: ({ resource }) => {
      const { address } = resource;
      if (resource.attributes['instance_type'] !== BIG) {
        return { ok: false, refusal: { address, code: 'already-right-sized', detail: 'small enough' } };
      }
      return {
        ok: true,
        recommendation: {
          resource,
          changes: [{ attribute: 'instance_type', from: BIG, to: SMALL }],
          monthlySavingUsd: this.machines.get(resource.name)!.saving,
          evidence: [{ label: 'CPU', observed: '20%', projected: '40%', limit: '80%' }],
          caveats: ['Changing the type stops and starts the instance.'],
          guards: [{ metric: 'cpu_percent', breachWhen: 'above', threshold: 80, sustainedPoints: 3, required: true }],
        },
      };
    },
    planEdits: ({ files, recommendations }) => {
      const refusals: Refusal[] = [];
      const plans = recommendations.flatMap((item) => {
        const found = sourceType(files, item.resource.name);
        const { address } = item.resource;
        if (found?.value !== BIG) {
          refusals.push({ address, code: 'drift', detail: `source has ${found?.value}` });
          return [];
        }
        const edits: SourceEdit[] = [{ file: 'main.tf', start: found.start, end: found.end, replacement: SMALL }];
        const trail = [{ file: 'main.tf', line: 1, description: address }];
        return [{ recommendations: [item], plan: { edits, trail, affected: [address] } }];
      });
      return { plans, refusals };
    },
    judge: ({ series, guards, deployedAt, now, soakMs, deadlineMs }) => {
      const cpu = series.find(({ metric }) => metric === 'cpu_percent')?.points ?? [];
      if (cpu.filter(({ v }) => v > guards[0]!.threshold).length >= 3)
        return { verdict: 'regressed', reason: 'CPU high' };
      if (now - deployedAt < soakMs) return { verdict: 'waiting', reason: 'soaking' };
      if (cpu.length > 0) return { verdict: 'healthy', reason: 'CPU fine' };
      return { verdict: now - deployedAt >= deadlineMs ? 'inconclusive' : 'waiting', reason: 'no data' };
    },
    metrics: METRICS,
  };
}

export const noCatalog = {} as Catalog;

export const config: EngineConfig = {
  rootDir: '',
  varFiles: [],
  fallbackRegion: 'us-east-1',
  lookbackDays: 14,
  periodSeconds: 3600,
  soakMs: 24 * HOUR,
  watchDeadlineMs: 72 * HOUR,
  deployDeadlineMs: 7 * 24 * HOUR,
  maxOpenPrs: 5,
  dryRun: false,
  minMonthlySavingUsd: 5,
};

export function engineFor(
  world: World,
  store: EngineStore,
  overrides: Partial<EngineConfig> = {},
  events: EngineEvent[] = [],
): ChangeEngine {
  return new ChangeEngine({
    cloud: world.cloud,
    forge: world.forge,
    stateSource: world.stateSource,
    store,
    catalog: noCatalog,
    clock: world.clock,
    config: { ...config, ...overrides },
    onEvent: (event) => events.push(event),
    steps: world.simpleSteps,
  });
}

function view({ number, url, state, mergeCommit }: PullRequest): PullRequest {
  return { number, url, state, mergeCommit };
}

function block(name: string): string {
  return `resource "aws_instance" "${name}" {\n  ami           = "ami-1"\n  instance_type = "${BIG}"\n}\n`;
}

function sourceType(files: FileSet, name: string): { value: string; start: number; end: number } | null {
  const text = files.get('main.tf') ?? '';
  const match = new RegExp(`"${name}" \\{[^}]*?instance_type = "([^"]*)"`).exec(text);
  if (!match) return null;
  const end = match.index + match[0].length - 1;
  return { value: match[1]!, start: end - match[1]!.length, end };
}
