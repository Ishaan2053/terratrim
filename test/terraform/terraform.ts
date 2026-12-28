import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join } from 'node:path';

/** What Terraform would create, by address. `unknown` marks what only an apply can tell. */
export type Planned = Map<string, Instance>;

export interface Instance {
  module?: string;
  type: string;
  name: string;
  index?: string | number;
  after: Record<string, unknown>;
  unknown: Record<string, unknown>;
}

interface PlanDocument {
  resource_changes?: {
    address: string;
    module_address?: string;
    type: string;
    name: string;
    index?: string | number;
    change: { after: Record<string, unknown>; after_unknown: Record<string, unknown> };
  }[];
}

/** The provider plans new resources without asking AWS, once nothing makes it check who we are. */
export const PROVIDER = `terraform {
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

export function hasTerraform(): boolean {
  return spawnSync('terraform', ['version'], { env: environment() }).status === 0;
}

/** Plans the creation of everything in the root module `root` of `files`. `dir` is ours to use, and to use again. */
export function plan(dir: string, files: Iterable<readonly [string, string]>, root: string, varFile: string): Planned {
  const source = join(dir, 'source');
  rmSync(source, { recursive: true, force: true });
  for (const [path, content] of files) {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), content);
  }
  const terraform = (...args: string[]) => run(args, join(source, root), { TF_DATA_DIR: join(dir, 'data') });
  terraform('init', '-backend=false', '-input=false', '-no-color');
  terraform('plan', '-input=false', '-no-color', `-var-file=${varFile}`, '-out=plan');
  const { resource_changes = [] } = JSON.parse(terraform('show', '-json', 'plan')) as PlanDocument;
  return new Map(
    resource_changes.map(({ address, module_address, type, name, index, change }) => [
      address,
      {
        type,
        name,
        ...(module_address !== undefined && { module: module_address }),
        ...(index !== undefined && { index }),
        after: change.after,
        unknown: change.after_unknown,
      },
    ]),
  );
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv): string {
  const options = { cwd, env: { ...environment(), ...env }, encoding: 'utf8', maxBuffer: 2 ** 30 } as const;
  const { status, error, stderr, stdout } = spawnSync('terraform', args, options);
  if (status !== 0) throw new Error(`terraform ${args[0]} failed: ${error?.message ?? stderr}`);
  return stdout;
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
