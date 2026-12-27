import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Cloud } from '../core/ports.js';
import { painter, wantsColour } from '../text/terminal.js';

export interface Io {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  isTty: boolean;
  columns: number | undefined;
  /** Replaced in tests, so that a scan needs no AWS account. */
  cloud?: Cloud | undefined;
  now?: () => number;
}

const HELP = `Terratrim finds oversized AWS resources, fixes the Terraform that sized them, and checks that the cut was safe.

Usage
  terratrim demo              Play the whole workflow on a simulated account. Needs nothing.
  terratrim scan [options]    Check a local directory once and print what would change.
  terratrim serve             Run continuously against a GitHub repository.
  terratrim --help | --version

Run "terratrim <command> --help" for details.
`;

const COMMAND_HELP: Record<string, string> = {
  demo: `Usage: terratrim demo

Plays a scan, pull requests, a deployment, a regression and a revert on a virtual clock.
Everything is simulated: no AWS, GitHub or Terraform is used. Set NO_COLOR=1 for plain text.
`,
  scan: `Usage: terratrim scan --state <file> [options]

Reads Terraform from a local directory, state from a file or S3, and metrics from AWS.
It changes nothing and needs no GitHub access. AWS credentials are found the usual way and only need the
read permissions in docs/iam-policy.json.

Options
  --state <location>   Terraform state, a file or s3://bucket/key. Repeat for several.
  --dir <path>         The repository. Default: the current directory
  --root <path>        The root module, relative to --dir. Default: .
  --var-file <path>    Extra .tfvars file, as passed to terraform. Repeat for several.
  --region <region>    For resources whose state names no region. Default: AWS_REGION, then us-east-1
  --json               Print the result as JSON

Settings from terratrim.json and TERRATRIM_* variables apply too. Options win over both.
Exits with 0 when the scan worked, whether or not it found something, 1 when it failed, 2 on wrong usage.
`,
  serve: `Usage: terratrim serve

Scans on a schedule, opens pull requests, and watches what was deployed. Settings come from terratrim.json in the
current directory and TERRATRIM_* variables, which win. Required:

  TERRATRIM_REPO     GitHub repository, as owner/name
  TERRATRIM_STATE    Terraform state files or s3://bucket/key, separated by commas
  GITHUB_TOKEN       Or GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY_FILE

It starts as a dry run, which opens nothing. Set TERRATRIM_DRY_RUN=false when you like what you see.
The status page is on http://127.0.0.1:3000. It has no login, so think before you set TERRATRIM_HOST.
`,
};

class UsageError extends Error {}

/** Returns the exit code, or null when the process should keep running. */
export async function runCli(args: string[], io: Io): Promise<number | null> {
  try {
    return await dispatch(args, io);
  } catch (error) {
    // Messages are written for people. A stack trace would only hide them.
    io.err(`${error instanceof Error ? error.message : String(error)}\n`);
    if (error instanceof UsageError) io.err('Run "terratrim --help" for usage.\n');
    return error instanceof UsageError ? 2 : 1;
  }
}

async function dispatch(args: string[], io: Io): Promise<number | null> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    io.out(HELP);
    return command === undefined ? 2 : 0;
  }
  if (command === '--version' || command === '-v') {
    io.out(`${version()}\n`);
    return 0;
  }
  const help = Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined;
  if (help === undefined) throw new UsageError(`Unknown command "${command}"`);
  if (rest.includes('--help') || rest.includes('-h')) {
    io.out(help);
    return 0;
  }

  if (command === 'scan') return scanCommand(rest, io);
  if (rest.length > 0) throw new UsageError(`"${command}" takes no arguments, got "${rest[0]}"`);
  // Loaded on demand: the demo should not wait for the AWS SDK, nor a scan for Nest.
  if (command === 'demo') {
    const { runDemo } = await import('../sim/demo.js');
    await runDemo((line) => io.out(`${line}\n`), painter(wantsColour(io.env, io.isTty)));
    return 0;
  }
  const { serve } = await import('./serve.js');
  await serve(io.env, io.cwd);
  return null;
}

async function scanCommand(args: string[], io: Io): Promise<number> {
  const flags = parseScanFlags(args);
  const { loadConfig } = await import('./config.js');
  const config = loadConfig(io.env, io.cwd, {
    ...(flags.state ? { state: flags.state } : {}),
    ...(flags.root !== undefined ? { rootDir: flags.root } : {}),
    ...(flags['var-file'] ? { varFiles: flags['var-file'] } : {}),
    ...(flags.region !== undefined ? { region: flags.region } : {}),
  });
  if (config.state.length === 0) throw new UsageError('Say where the Terraform state is, with --state');

  const [{ scan, renderScan, failedCompletely }, { createStateSource }, { AwsCloud }, { loadCatalog }] =
    await Promise.all([
      import('./scan.js'),
      import('./adapters.module.js'),
      import('../aws/cloud.js'),
      import('../aws/catalog.js'),
    ]);
  const report = await scan({
    config,
    dir: resolve(io.cwd, flags.dir ?? '.'),
    cloud: io.cloud ?? new AwsCloud({ fallbackRegion: config.region }),
    stateSource: createStateSource(config, io.cwd),
    catalog: loadCatalog(),
    clock: { now: io.now ?? Date.now },
  });
  if (flags.json) io.out(`${JSON.stringify(report, null, 2)}\n`);
  else {
    const width = Math.min(Math.max(io.columns ?? 100, 60), 120);
    io.out(renderScan(report, painter(wantsColour(io.env, io.isTty)), width));
  }
  if (!failedCompletely(report)) return 0;
  io.err('Nothing could be checked. Are AWS credentials available, with the permissions in docs/iam-policy.json?\n');
  return 1;
}

function parseScanFlags(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        state: { type: 'string', multiple: true },
        dir: { type: 'string' },
        root: { type: 'string' },
        'var-file': { type: 'string', multiple: true },
        region: { type: 'string' },
        json: { type: 'boolean' },
      },
    }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function version(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  return typeof manifest === 'object' && manifest !== null && 'version' in manifest ? String(manifest.version) : '?';
}
