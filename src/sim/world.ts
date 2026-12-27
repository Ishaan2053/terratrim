import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../aws/catalog.js';
import { ChangeEngine, type EngineConfig, type EngineEvent } from '../change/engine.js';
import type { EngineStore } from '../change/store.js';
import type { Catalog, Forge } from '../core/ports.js';
import type { FileSet, ManagedResource } from '../core/types.js';
import { readTerraformDir } from '../local/forge.js';
import { parseState } from '../terraform/state.js';
import { SimAccount, type Workload } from './account.js';
import { VirtualClock } from './clock.js';
import { SimRepo } from './repo.js';
import { SimTerraform } from './terraform.js';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

// src/sim and dist/sim are equally deep, so this resolves from both.
export const SHOP_DIR = fileURLToPath(new URL('../../examples/shop', import.meta.url));

/** A Monday morning, so that the first days after deployment are normal working days. */
const START = Date.UTC(2026, 0, 5, 9);

/** Load for every resource in examples/shop, chosen so that each one tells a different story. */
const SHOP_LOAD: Record<string, Workload> = {
  'module.service["checkout"].aws_instance.this': service(1.0, 4.1),
  'module.service["search"].aws_instance.this': service(1.15, 4.6),
  'aws_instance.api': { kind: 'ec2', cores: 4.4, memoryGiB: 7, networkMbps: 900, agent: true },
  'aws_instance.cache': { kind: 'ec2', cores: 0.6, memoryGiB: 26, networkMbps: 700, agent: true },
  'aws_instance.reports': { kind: 'ec2', cores: 1.6, memoryGiB: 7, networkMbps: 60, agent: true },
  'aws_instance.ci': { kind: 'ec2', cores: 1.2, memoryGiB: 6, networkMbps: 200, agent: false },
  'aws_instance.bastion': { kind: 'ec2', cores: 0.05, memoryGiB: 0.5, networkMbps: 1, agent: true },
  'aws_instance.legacy': { kind: 'ec2', cores: 0.4, memoryGiB: 3, networkMbps: 20, agent: true },
  'aws_db_instance.orders': { kind: 'rds', cores: 0.9, memoryGiB: 9, connections: 140, latencyMs: 1.1 },
  'aws_ebs_volume.uploads': { kind: 'ebs', iops: 900, throughputMibps: 60 },
};

function service(cores: number, memoryGiB: number): Workload {
  return { kind: 'ec2', cores, memoryGiB, networkMbps: 300, agent: true };
}

export interface Shop {
  files: FileSet;
  state: unknown;
}

export async function loadShop(): Promise<Shop> {
  const [files, state] = await Promise.all([
    readTerraformDir(SHOP_DIR),
    readFile(join(SHOP_DIR, 'terraform.tfstate'), 'utf8'),
  ]);
  return { files, state: JSON.parse(state) };
}

/** A shorter watch than the real default, so that the story fits on a screen. */
export const SIM_CONFIG: EngineConfig = {
  rootDir: '.',
  varFiles: [],
  fallbackRegion: 'us-east-1',
  lookbackDays: 21,
  periodSeconds: 3600,
  soakMs: 7 * DAY_MS,
  watchDeadlineMs: 14 * DAY_MS,
  deployDeadlineMs: 14 * DAY_MS,
  maxOpenPrs: 5,
  dryRun: false,
  minMonthlySavingUsd: 5,
};

/** Everything around the engine: an AWS account, a repository, a deploy pipeline and a clock. */
export class SimWorld {
  readonly clock = new VirtualClock(START);
  readonly start = START;
  readonly catalog: Catalog = loadCatalog();
  readonly account: SimAccount;
  readonly repo: SimRepo;
  readonly terraform: SimTerraform;

  constructor(shop: Shop, options: { seed?: string; load?: Record<string, Workload> } = {}) {
    this.account = new SimAccount({ clock: this.clock, catalog: this.catalog, seed: options.seed ?? 'shop' });
    this.repo = new SimRepo(shop.files);
    this.terraform = new SimTerraform(shop.state, { repo: this.repo, rootDir: '.', varFiles: [] }, this.account);
    for (const resource of parseState(shop.state, 'us-east-1')) {
      const workload = { ...SHOP_LOAD, ...options.load }[resource.address];
      if (!workload) throw new Error(`No simulated load for ${resource.address}`);
      this.account.create(resource.id, workload, live(resource), tags(resource));
    }
  }

  resource(address: string): ManagedResource {
    const found = this.terraform.resources().find((resource) => resource.address === address);
    if (!found) throw new Error(`No simulated resource ${address}`);
    return found;
  }

  /** The engine gets ports only. Nothing here lets it look behind them. */
  engine(
    store: EngineStore,
    options: { config?: Partial<EngineConfig>; onEvent?: (event: EngineEvent) => void; forge?: Forge } = {},
  ): ChangeEngine {
    return new ChangeEngine({
      cloud: this.account.cloud,
      forge: options.forge ?? this.repo.forge,
      stateSource: this.terraform.stateSource,
      store,
      catalog: this.catalog,
      clock: this.clock,
      config: { ...SIM_CONFIG, ...options.config },
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    });
  }
}

function live({ kind, attributes }: ManagedResource): Record<string, string | number> {
  const names = { ec2: ['instance_type'], rds: ['instance_class'], ebs: ['type', 'iops', 'throughput'] }[kind];
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = attributes[name];
      return typeof value === 'string' || typeof value === 'number' ? [[name, value]] : [];
    }),
  );
}

function tags({ attributes }: ManagedResource): Record<string, string> {
  const value = attributes['tags'];
  if (typeof value !== 'object' || value === null) return {};
  return Object.fromEntries(Object.entries(value).map(([key, text]) => [key, String(text)]));
}
