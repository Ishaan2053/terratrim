import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { ROOT, VAR_FILE } from './configurations.js';
import type { Schemas } from './filled-state.js';

export interface ResourceChange {
  address: string;
  /** Data sources are only listed when Terraform will read them during the apply. */
  mode: 'managed' | 'data';
  module_address?: string;
  type: string;
  name: string;
  index?: string | number;
  provider_name: string;
  change: {
    actions: string[];
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    /** What only the apply can tell. */
    after_unknown: Record<string, unknown>;
  };
}

/** What Terraform plans for one configuration. */
export interface Plan {
  resources: ResourceChange[];
  outputs: Record<string, { actions: string[] }>;
  /** The outputs whose value is known. */
  outputValues: Record<string, { value?: unknown; type?: unknown }>;
  /** Addresses of the actions that would run. */
  actions: string[];
  /** Addresses of the resources whose conditions do not hold. */
  failed: string[];
}

/** The parts of a state file that belong to one configuration. */
export interface State {
  resources: object[];
  outputs: Record<string, object>;
}

export interface Configuration {
  files: ReadonlyMap<string, string>;
  state?: State;
}

/** The parts of `terraform show -json` that we use. */
interface PlanDocument {
  resource_changes?: ResourceChange[];
  output_changes?: Plan['outputs'];
  planned_values: { outputs?: Plan['outputValues'] };
  action_invocations?: { address: string }[];
  checks?: { instances?: { address: { to_display: string }; status: string }[] }[];
}

/** The provider plans new resources without asking AWS, once nothing makes it check who we are. */
const PROVIDER = `terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region                      = "us-east-1"
  access_key                  = "fake"
  secret_key                  = "fake"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
  skip_requesting_account_id  = true
}
`;

const required = process.env['REQUIRE_TERRAFORM_ORACLE'] === '1';
// The provider is large, so without a cache it is only downloaded on request.
export const skip =
  !required &&
  !(process.env['TF_PLUGIN_CACHE_DIR'] && spawnSync('terraform', ['version'], { env: environment() }).status === 0);
export const note = skip ? ' (SKIPPED: needs Terraform and TF_PLUGIN_CACHE_DIR)' : '';

/** Nothing listens here, so the provider cannot ask AWS anything. */
const NOWHERE = 'http://127.0.0.1:1';

/** Runs Terraform on configurations that share one root module, where a number tells their names apart. */
export class Terraform {
  private readonly root: string;

  /** `dir` is ours to use. The provider takes `endpoint` for every service of AWS. */
  constructor(
    private readonly dir: string,
    private readonly endpoint = NOWHERE,
  ) {
    this.root = join(dir, 'source', ROOT);
  }

  /** The plan of each configuration. Without a state, it creates everything. */
  async plan(all: readonly Configuration[]): Promise<Plan[]> {
    this.write(all);
    await this.run('init', '-backend=false', '-input=false', '-no-color');
    const args = ['-input=false', '-no-color', '-refresh=false', `-var-file=${VAR_FILE}`, '-out=plan'];
    await this.run('plan', ...args).catch((error: Error) => {
      // The plan is complete all the same, apart from what uses the resource.
      const errors = error.message.match(/^Error: .*/gm) ?? [];
      if (errors.length === 0 || errors.some((text) => !text.includes('Resource postcondition failed'))) throw error;
    });
    return split(JSON.parse(await this.run('show', '-json', 'plan')) as PlanDocument, all.length);
  }

  /** Can be called after a plan. */
  async schemas(): Promise<Schemas> {
    const { provider_schemas } = JSON.parse(await this.run('providers', 'schema', '-json'));
    return provider_schemas;
  }

  private write(all: readonly Configuration[]): void {
    const together = new Map([
      [`${ROOT}/provider.tf`, PROVIDER],
      [`${ROOT}/${VAR_FILE}`, ''],
    ]);
    const state = { version: 4, terraform_version: '1.0.0', serial: 1, lineage: 'x', resources: [], outputs: {} };
    for (const [i, { files, state: own }] of all.entries()) {
      const numbered = (text: string) => text.replaceAll('_X', `_${i}`);
      for (const [path, text] of files) {
        together.set(numbered(path), (together.get(numbered(path)) ?? '') + numbered(text));
      }
      const { resources = [], outputs = {} } = JSON.parse(numbered(JSON.stringify(own ?? {}))) as Partial<State>;
      (state.resources as object[]).push(...resources);
      Object.assign(state.outputs, outputs);
    }
    together.set(`${ROOT}/terraform.tfstate`, JSON.stringify(state));
    rmSync(join(this.dir, 'source'), { recursive: true, force: true });
    for (const [path, content] of together) {
      const file = join(this.dir, 'source', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }

  /** Not in this thread, which may have to answer the provider. */
  private async run(...args: string[]): Promise<string> {
    const env = { ...environment(), TF_DATA_DIR: join(this.dir, 'data'), AWS_ENDPOINT_URL: this.endpoint };
    const { stdout } = await promisify(execFile)('terraform', args, { cwd: this.root, env, maxBuffer: 2 ** 30 });
    return stdout;
  }
}

function split(document: PlanDocument, count: number): Plan[] {
  const plans = Array.from(
    { length: count },
    (): Plan => ({ resources: [], outputs: {}, outputValues: {}, actions: [], failed: [] }),
  );
  const planOf = (address: string): Plan => {
    const plan = plans[Number(/_(\d+)(?!\w)/.exec(address)?.[1])];
    if (!plan) throw new Error(`${address} belongs to no configuration`);
    return plan;
  };
  for (const change of document.resource_changes ?? []) planOf(change.address).resources.push(change);
  for (const [name, change] of Object.entries(document.output_changes ?? {})) planOf(name).outputs[name] = change;
  for (const [name, value] of Object.entries(document.planned_values.outputs ?? {})) {
    if ('value' in value) planOf(name).outputValues[name] = value;
  }
  for (const { address } of document.action_invocations ?? []) planOf(address).actions.push(address);
  for (const { address, status } of (document.checks ?? []).flatMap(({ instances = [] }) => instances)) {
    if (status === 'fail') planOf(address.to_display).failed.push(address.to_display);
  }
  return plans.map((plan, i) => JSON.parse(JSON.stringify(plan).replace(new RegExp(`_${i}\\b`, 'g'), '_X')) as Plan);
}

/** Without the credentials and the Terraform settings of whoever runs the tests. */
function environment(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([name]) => !/^(AWS_|TF_(?!PLUGIN_CACHE_DIR))/i.test(name));
  return {
    ...Object.fromEntries(own),
    AWS_CONFIG_FILE: devNull,
    AWS_SHARED_CREDENTIALS_FILE: devNull,
    AWS_EC2_METADATA_DISABLED: 'true',
    CHECKPOINT_DISABLE: '1',
    // There is no lock file here, and without one Terraform would download the provider again despite the cache.
    TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE: '1',
  };
}
