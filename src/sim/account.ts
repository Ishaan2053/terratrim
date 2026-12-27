import type { Catalog, Clock, Cloud, InstanceSpec } from '../core/ports.js';
import { HOUR_MS, MINUTE_MS } from '../core/time.js';
import type { DataPoint, ManagedResource, MetricName, Series } from '../core/types.js';

/**
 * What a resource is asked to do, in absolute units at the busiest hour of a normal weekday. Percentages follow from the
 * size it runs on, which is what makes a resize matter.
 */
export type Workload = { startedAt?: number } & (
  | { kind: 'ec2'; cores: number; memoryGiB: number; networkMbps: number; agent: boolean }
  | { kind: 'rds'; cores: number; memoryGiB: number; connections: number; latencyMs: number }
  | { kind: 'ebs'; iops: number; throughputMibps: number }
);

type Live = Record<string, string | number>;

interface Machine {
  workload: Workload;
  tags: Record<string, string>;
  /** Oldest first. The past keeps the size it had, so old metrics do not change after a resize. */
  sizes: { from: number; live: Live }[];
  growth: { from: number; factor: number }[];
  agentUntil: number;
}

const GIB = 1024 ** 3;
/** Finest level at which load changes. Longer periods combine several samples, as CloudWatch does. */
const SAMPLE_MS = 5 * MINUTE_MS;
const PEAK_HOUR_UTC = 15;
const NIGHT_LEVEL = 0.35;
const WEEKEND_LEVEL = 0.7;
const NOISE = 0.06;
/** The busiest minute of a volume, compared with the average around it. */
const MINUTE_BURST = 1.3;
/** A stopped instance reports nothing while it changes size. */
const RESIZE_MS = 5 * MINUTE_MS;

/**
 * A pretend AWS account. The simulation changes it through these methods; the workflow only ever gets `cloud`, which has
 * the read methods of the port and nothing else.
 */
export class SimAccount {
  readonly #machines = new Map<string, Machine>();
  readonly #clock: Clock;
  readonly #catalog: Catalog;
  readonly #seed: string;
  readonly #hashes = new Map<string, number>();
  readonly cloud: Cloud;

  constructor(options: { clock: Clock; catalog: Catalog; seed: string }) {
    this.#clock = options.clock;
    this.#catalog = options.catalog;
    this.#seed = options.seed;
    this.cloud = Object.freeze<Cloud>({
      tags: async (resource) => ({ ...this.#machines.get(resource.id)?.tags }),
      liveAttributes: async (resource) => {
        const machine = this.#machines.get(resource.id);
        return machine ? { ...machine.sizes.at(-1)!.live } : null;
      },
      sizeHistory: async (resource, range) => {
        const changedAt = this.#machines.get(resource.id)?.sizes.at(-1)?.from ?? Number.NEGATIVE_INFINITY;
        return { changedAt: Number.isFinite(changedAt) ? changedAt : null, knownFrom: range.from };
      },
      metrics: async (resource, names, range, periodSeconds) => {
        const machine = this.#machines.get(resource.id);
        if (!machine) return [];
        const period = periodSeconds * 1000;
        // The future is unknown, even to a caller that asks for it, and an unfinished period is not published.
        const end = Math.floor(Math.min(range.to, this.#clock.now()) / period) * period;
        const start = Math.ceil(range.from / period) * period;
        return names.flatMap((metric): Series[] => {
          const points: DataPoint[] = [];
          for (let t = start; t < end; t += period) {
            const v = this.#aggregate(resource, machine, metric, t, period);
            if (v !== null) points.push({ t, v });
          }
          return points.length > 0 ? [{ metric, periodSeconds, points }] : [];
        });
      },
    });
  }

  create(id: string, workload: Workload, live: Live, tags: Record<string, string> = {}): void {
    this.#machines.set(id, {
      workload,
      tags,
      sizes: [{ from: Number.NEGATIVE_INFINITY, live }],
      growth: [],
      agentUntil: Number.POSITIVE_INFINITY,
    });
  }

  resize(id: string, changes: Live): void {
    const { sizes } = this.#get(id);
    sizes.push({ from: this.#clock.now(), live: { ...sizes.at(-1)!.live, ...changes } });
  }

  /** Multiplies demand from now on: more users, a new feature, a retry storm. */
  grow(id: string, factor: number): void {
    this.#get(id).growth.push({ from: this.#clock.now(), factor });
  }

  /** The memory agent stops reporting. Everything else about the instance goes on as before. */
  stopAgent(id: string): void {
    this.#get(id).agentUntil = this.#clock.now();
  }

  #get(id: string): Machine {
    const machine = this.#machines.get(id);
    if (!machine) throw new Error(`No simulated resource ${id}`);
    return machine;
  }

  #aggregate(
    resource: ManagedResource,
    machine: Machine,
    metric: MetricName,
    start: number,
    period: number,
  ): number | null {
    const values: number[] = [];
    for (let t = start; t < start + period; t += Math.min(SAMPLE_MS, period)) {
      const v = this.#sample(resource, machine, metric, t);
      if (v !== null) values.push(v);
    }
    if (values.length === 0) return null;
    if (metric === 'freeable_memory_bytes') return Math.min(...values);
    const averaged =
      metric === 'volume_iops' || metric === 'volume_throughput_mibps' || metric === 'network_bytes_per_second';
    return averaged ? values.reduce((sum, v) => sum + v, 0) / values.length : Math.max(...values);
  }

  #sample(resource: ManagedResource, machine: Machine, metric: MetricName, t: number): number | null {
    const { workload, sizes, growth } = machine;
    if (t < (workload.startedAt ?? Number.NEGATIVE_INFINITY)) return null;
    // Loops rather than findLast and reduce: this is where nearly all of the demo's time goes.
    let last = sizes.length - 1;
    while (sizes[last]!.from > t) last--;
    const size = sizes[last]!;
    if (t < size.from + RESIZE_MS) return null;

    let grown = 1;
    for (const { from, factor } of growth) if (from <= t) grown *= factor;
    const demand = rhythm(t) * grown * (1 + NOISE * (2 * this.#random(resource.id, t) - 1));

    if (workload.kind === 'ebs') {
      if (metric === 'volume_iops') return workload.iops * demand;
      if (metric === 'volume_throughput_mibps') return workload.throughputMibps * demand;
      if (metric === 'volume_peak_iops') return workload.iops * demand * MINUTE_BURST;
      if (metric === 'volume_peak_throughput_mibps') return workload.throughputMibps * demand * MINUTE_BURST;
      return null;
    }
    const spec = this.#spec(workload.kind, size.live);
    const cpu = Math.min(100, ((workload.cores * demand) / spec.vcpu) * 100);
    // Memory follows load only loosely: most of it is held whether or not anyone is using the service.
    const memoryGiB = Math.min(spec.memoryGiB, workload.memoryGiB * (0.8 + 0.2 * demand));
    if (metric === 'cpu_percent') return cpu;
    if (workload.kind === 'ec2') {
      if (metric === 'status_check_failed') return 0;
      if (metric === 'network_bytes_per_second') return (workload.networkMbps * demand * 1e6) / 8;
      if (metric === 'memory_used_percent' && workload.agent && t < machine.agentUntil) {
        return (memoryGiB / spec.memoryGiB) * 100;
      }
      return null;
    }
    if (metric === 'freeable_memory_bytes') return (spec.memoryGiB - memoryGiB) * GIB;
    if (metric === 'db_connections') return Math.round(workload.connections * demand);
    if (metric === 'read_latency_seconds' || metric === 'write_latency_seconds') {
      // Queueing: barely noticeable until the CPU is nearly full, then steep.
      return workload.latencyMs / 1000 / Math.max(0.05, 1 - (cpu / 100) ** 4);
    }
    return null;
  }

  #spec(kind: 'ec2' | 'rds', live: Live): InstanceSpec {
    const type = String(live[kind === 'ec2' ? 'instance_type' : 'instance_class']);
    const spec = kind === 'ec2' ? this.#catalog.ec2(type) : this.#catalog.rds(type);
    if (!spec) throw new Error(`Unknown simulated size ${type}`);
    return spec;
  }

  /** Depends only on its inputs, so asking twice, or in another order, gives the same history. */
  #random(id: string, t: number): number {
    let hash = this.#hashes.get(id);
    if (hash === undefined) {
      hash = 0x811c9dc5;
      for (const char of `${this.#seed}/${id}`) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
      this.#hashes.set(id, hash);
    }
    hash = Math.imul(hash ^ Math.floor(t / SAMPLE_MS), 0x01000193);
    hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d);
    hash = Math.imul(hash ^ (hash >>> 12), 0x297a2d39);
    return ((hash ^ (hash >>> 15)) >>> 0) / 2 ** 32;
  }
}

const SAMPLES_PER_DAY = (24 * HOUR_MS) / SAMPLE_MS;
/** Worked out once, because a simulated month asks for it millions of times. */
const DAILY = Float64Array.from({ length: SAMPLES_PER_DAY }, (_, i) => {
  const hoursFromPeak = (i * SAMPLE_MS) / HOUR_MS - PEAK_HOUR_UTC;
  return NIGHT_LEVEL + (1 - NIGHT_LEVEL) * (0.5 + 0.5 * Math.cos((hoursFromPeak / 24) * 2 * Math.PI));
});

/** 1 at the weekday peak, lower at night and at weekends. */
function rhythm(t: number): number {
  const slot = Math.floor(t / SAMPLE_MS);
  // The epoch was a Thursday, so this counts from Sunday.
  const weekday = (Math.floor(slot / SAMPLES_PER_DAY) + 4) % 7;
  return DAILY[slot % SAMPLES_PER_DAY]! * (weekday === 0 || weekday === 6 ? WEEKEND_LEVEL : 1);
}
