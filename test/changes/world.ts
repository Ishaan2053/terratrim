import type { TestingModuleBuilder } from '@nestjs/testing';
import { CostAnalysisService } from '../../src/analysis/cost-analysis.service.js';
import { JUDGE, type Judge } from '../../src/analysis/judge.js';
import type { WorkflowOptions } from '../../src/changes/changes.module-definition.js';
import { InventoryService } from '../../src/changes/inventory.service.js';
import { SourcePlanner } from '../../src/changes/source-planner.js';
import {
  BranchUnusableError,
  type ChangeStore,
  type Clock,
  type Cloud,
  type Forge,
  type OpenPullRequest,
  type PullRequest,
  type StateSource,
} from '../../src/core/ports.js';
import type { FileSet, ManagedResource, MetricName, Refusal, Series, SourceEdit } from '../../src/core/types.js';
import type { DomainEvent } from '../../src/events/events.js';
import { merge3 } from '../../src/text/diff.js';
import { createWorkflow, type Workflow } from '../support/workflow.js';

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
  /** Machines whose CPU is too high at the small size, whatever `smallCpu` says. */
  hot = new Set<string>();
  metricsFail = new Set<string>();
  /** What each branch holds. A branch outlives a process that died before it opened the pull request. */
  branches = new Map<string, FileSet>();
  /** Called when the branch exists and the pull request does not yet. */
  betweenBranchAndPr: () => void = () => {};
  /** Applied to every forge call, so concurrent workflows really interleave. */
  pause: () => Promise<void> = async () => {};

  /**
   * With `shared`, one local sizes every machine, so they can only change together. With `map`, each has its own entry in
   * one local, on neighbouring lines.
   */
  constructor(
    machines: Record<string, number> = { web: 70 },
    private readonly layout: 'blocks' | 'shared' | 'map' = 'blocks',
  ) {
    for (const [name, saving] of Object.entries(machines)) {
      this.machines.set(name, { id: `i-${name}`, type: BIG, saving });
    }
    const names = Object.keys(machines);
    const entries = names.map((name) => `    ${name} = "${BIG}"\n`).join('');
    const { locals, size } = {
      blocks: { locals: [], size: () => `"${BIG}"` },
      shared: { locals: [`locals {\n  size = "${BIG}"\n}\n`], size: () => 'local.size' },
      map: { locals: [`locals {\n  sizes = {\n${entries}  }\n}\n`], size: (name: string) => `local.sizes.${name}` },
    }[layout];
    this.commit({ 'main.tf': [...locals, ...names.map((name) => block(name, size(name)))].join('\n') });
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

  /** Throws on a conflict, like the button that GitHub then disables. */
  merge(number: number): void {
    const pr = this.prs[number - 1]!;
    const base = this.commits.find(({ id }) => id === pr.request.baseCommit)!.files;
    const merged = [...pr.request.files].map(([path, content]) => {
      const text = merge3(base.get(path)!, this.head.files.get(path)!, content);
      if (text === null) throw new Error(`Pull request #${number} conflicts in ${path}`);
      return [path, text];
    });
    this.commit(Object.fromEntries(merged));
    pr.state = 'merged';
    pr.mergeCommit = this.head.id;
  }

  close(number: number): void {
    this.prs[number - 1]!.state = 'closed';
  }

  reopen(number: number): void {
    this.prs[number - 1]!.state = 'open';
  }

  /** `terraform apply`: live values follow the source. With names, an apply that got no further than these. */
  apply(...names: string[]): void {
    for (const [name, machine] of this.machines) {
      if (names.length > 0 && !names.includes(name)) continue;
      machine.type = sourceType(this.head.files, name)?.value ?? machine.type;
    }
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
      const { branch, files } = request;
      const left = this.branches.get(branch);
      if (left && !sameContent(left, files)) throw new BranchUnusableError(`Branch ${branch} has different content`);
      const base = this.commits.find(({ id }) => id === request.baseCommit)!.files;
      if (!left && [...files].every(([path, content]) => base.get(path) === content)) {
        throw new BranchUnusableError(`${branch} would not change any file`);
      }
      this.branches.set(branch, files);
      this.betweenBranchAndPr();
      const number = this.prs.length + 1;
      const pr = { number, url: `https://example.test/${number}`, state: 'open' as const, mergeCommit: null, request };
      this.prs.push(pr);
      return view(pr);
    },
    getPullRequest: async (number) => {
      await this.pause();
      return view(this.prs[number - 1]!);
    },
    findPullRequest: async (branch) => {
      await this.pause();
      const found = this.prs.find((pr) => pr.request.branch === branch);
      return found ? view(found) : null;
    },
  };

  readonly cloud: Cloud = {
    tags: async () => ({}),
    sizeHistory: async (_, { from }) => ({ changedAt: null, knownFrom: from }),
    liveAttributes: async (resource) => {
      const machine = [...this.machines.values()].find(({ id }) => id === resource.id);
      return machine ? { instance_type: machine.type } : null;
    },
    metrics: async (resource, names, range, periodSeconds) => {
      if (this.metricsFail.has(resource.name)) throw new Error('Throttled');
      const small = this.machines.get(resource.name)?.type === SMALL;
      const values: Partial<Record<MetricName, number>> = {
        cpu_percent: small ? (this.hot.has(resource.name) ? 99 : this.smallCpu) : 20,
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

  /** Simple stand-ins for tracing and rules, see `simplified`. */
  readonly inventory: Pick<InventoryService, 'load'> = {
    load: async () => {
      await this.stateSource.load();
      return [...this.machines].map(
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
      );
    },
  };

  readonly analysis: Pick<CostAnalysisService, 'metricsFor' | 'evaluate'> = {
    metricsFor: () => ['cpu_percent', 'memory_used_percent', 'network_bytes_per_second', 'status_check_failed'],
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
  };

  readonly planner: Pick<SourcePlanner, 'check' | 'plan' | 'consumers'> = {
    check: () => {},
    consumers: (_head, _base, plan) => ({ addresses: plan.affected, problems: [] }),
    plan: async ({ files, recommendations }) => {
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
      const [first] = plans;
      if (this.layout !== 'shared' || !first) return { plans, refusals };
      const affected = recommendations.map(({ resource }) => resource.address);
      return { plans: [{ recommendations: [...recommendations], plan: { ...first.plan, affected } }], refusals };
    },
  };

  readonly judge: Judge = ({ series, guards, deployedAt, now, soakMs, deadlineMs }) => {
    const cpu = series.find(({ metric }) => metric === 'cpu_percent')?.points ?? [];
    if (cpu.filter(({ v }) => v > guards[0]!.threshold).length >= 3)
      return { verdict: 'regressed', reason: 'CPU high' };
    if (now - deployedAt < soakMs) return { verdict: 'waiting', reason: 'soaking' };
    if (cpu.length > 0) return { verdict: 'healthy', reason: 'CPU fine' };
    return { verdict: now - deployedAt >= deadlineMs ? 'inconclusive' : 'waiting', reason: 'no data' };
  };
}

export const config: WorkflowOptions = {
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

export function portsOf(world: World, store: ChangeStore) {
  return { cloud: world.cloud, forge: world.forge, stateSource: world.stateSource, clock: world.clock, store };
}

/** Replaces tracing, rules and judging, so that a test is about the workflow only. */
export const simplified = (world: World) => (builder: TestingModuleBuilder) =>
  builder
    .overrideProvider(InventoryService)
    .useValue(world.inventory)
    .overrideProvider(CostAnalysisService)
    .useValue(world.analysis)
    .overrideProvider(SourcePlanner)
    .useValue(world.planner)
    .overrideProvider(JUDGE)
    .useValue(world.judge);

export function workflowFor(
  world: World,
  store: ChangeStore,
  overrides: Partial<WorkflowOptions> = {},
  events: DomainEvent[] = [],
): Promise<Workflow> {
  return createWorkflow(portsOf(world, store), { ...config, ...overrides }, events, simplified(world));
}

function sameContent(a: FileSet, b: FileSet): boolean {
  return a.size === b.size && [...a].every(([path, content]) => b.get(path) === content);
}

function view({ number, url, state, mergeCommit }: PullRequest): PullRequest {
  return { number, url, state, mergeCommit };
}

function block(name: string, size: string): string {
  return `resource "aws_instance" "${name}" {\n  ami           = "ami-1"\n  instance_type = ${size}\n}\n`;
}

function sourceType(files: FileSet, name: string): { value: string; start: number; end: number } | null {
  const text = files.get('main.tf') ?? '';
  const own = new RegExp(`"${name}" \\{[^}]*?instance_type = "([^"]*)"`).exec(text);
  const entry = new RegExp(`^ {4}${name} = "([^"]*)"`, 'm').exec(text);
  const match = own ?? entry ?? (text.includes(`"${name}"`) ? / {2}size = "([^"]*)"/.exec(text) : null);
  if (!match) return null;
  const end = match.index + match[0].length - 1;
  return { value: match[1]!, start: end - match[1]!.length, end };
}
