import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Cloud } from '../core/ports.js';
import { codeOf, messageOf } from '../core/values.js';
import { type Paint, painter, wantsColour } from '../text/terminal.js';
import { COMMANDS, helpFor, overview } from './help.js';
import type { ScanOptions } from './scan.module.js';

export interface Io {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  isTty: boolean;
  columns: number | undefined;
  /** What to type to run this program again. Default: terratrim */
  command?: string;
  /** Replaced in tests, so that a scan needs no AWS account. */
  cloud?: Cloud | undefined;
  now?: () => number;
}

/** `command` is the subcommand whose help would have avoided the mistake. */
class UsageError extends Error {
  constructor(
    message: string,
    readonly command?: string,
  ) {
    super(message);
  }
}

/** Returns the exit code, or null when the process should keep running. */
export async function runCli(args: string[], io: Io): Promise<number | null> {
  try {
    return await dispatch(args, io);
  } catch (error) {
    // Messages are written for people. A stack trace would only hide them.
    const message = messageOf(error);
    io.err(`${message}\n`);
    // Reading state from S3 is the first thing that needs credentials, and the SDK only names its error.
    if (message.includes('CredentialsProviderError')) io.err(`${AWS_ADVICE}\n`);
    if (!(error instanceof UsageError)) return 1;
    io.err(`Run "${[nameOf(io), error.command, '--help'].filter(Boolean).join(' ')}" for usage.\n`);
    return 2;
  }
}

const AWS_ADVICE =
  'Are AWS credentials available, for example through AWS_PROFILE, with the permissions in docs/iam-policy.json?';
const nameOf = (io: Io): string => io.command ?? 'terratrim';

async function dispatch(args: string[], io: Io): Promise<number | null> {
  const [command, ...rest] = args;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    io.out(overview(nameOf(io)));
    return command === undefined ? 2 : 0;
  }
  if (command === '--version' || command === '-v') {
    io.out(`${version()}\n`);
    return 0;
  }
  const help = helpFor(command, nameOf(io));
  if (help === null) throw new UsageError(`Unknown command "${command}". There is ${COMMANDS.join(', ')}`);
  if (rest.includes('--help') || rest.includes('-h')) {
    io.out(help);
    return 0;
  }

  if (command === 'scan') return scanCommand(rest, io);
  if (command === 'explain') return explainCommand(rest, io);
  if (rest.length > 0) throw new UsageError(`"${command}" takes no arguments, got "${rest[0]}"`, command);
  // Everything below is loaded on demand: help and mistakes should not have to wait for Nest, nor the demo for GitHub.
  if (command === 'demo') {
    const { runDemo } = await import('../sim/demo.js');
    await runDemo((line) => io.out(`${line}\n`), paintFor(io), nameOf(io));
    return 0;
  }
  await serveCommand(io);
  return null;
}

async function serveCommand(io: Io): Promise<void> {
  const { loadServiceSettings } = await import('../configuration/config.js');
  const settings = loadServiceSettings(io.env, io.cwd);
  const { serve } = await import('../app/serve.js');
  try {
    await serve(settings, io.cwd);
  } catch (error) {
    const { host, port } = settings.config;
    if (codeOf(error) === 'EADDRINUSE') {
      throw new Error(`Port ${port} on ${host} is already in use. Stop what uses it, or set TERRATRIM_PORT`);
    }
    if (codeOf(error) === 'EADDRNOTAVAIL') {
      throw new Error(`${host} is not an address of this machine. Set TERRATRIM_HOST to one that is`);
    }
    throw error;
  }
}

async function scanCommand(args: string[], io: Io): Promise<number> {
  const { flags, extra } = parseFlags('scan', args);
  if (extra.length > 0) throw new UsageError(`"scan" takes only options, got "${extra[0]}"`, 'scan');
  const options = await scanOptions('scan', flags, io);
  const [{ scan }, { nothingChecked, renderScan }] = await Promise.all([
    import('./scan.module.js'),
    import('./scan-report.js'),
  ]);
  const report = await scan(options);
  io.out(flags.json ? json(report) : renderScan(report, paintFor(io), widthFor(io)));
  if (nothingChecked(report)) {
    io.err(`Nothing could be checked. ${AWS_ADVICE}\n`);
    return 1;
  }
  if (!flags.json && report.findings.length + report.refusals.length > 0) {
    io.out(`\nFor the whole story of one resource: ${nameOf(io)} explain <address>, with the same options\n`);
  }
  return 0;
}

async function explainCommand(args: string[], io: Io): Promise<number> {
  const { flags, extra } = parseFlags('explain', args);
  const [address, second] = extra;
  if (address === undefined) throw new UsageError('Say which resource to explain, by its Terraform address', 'explain');
  if (second !== undefined) throw new UsageError(`"explain" takes one address, got "${second}" too`, 'explain');
  const options = await scanOptions('explain', flags, io);
  const [{ explain }, { renderExplanation }] = await Promise.all([
    import('./scan.module.js'),
    import('./explanation.js'),
  ]);
  const explanation = await explain(options, address);
  io.out(flags.json ? json(explanation) : renderExplanation(explanation, paintFor(io), widthFor(io)));
  return explanation.outcome === 'not-checked' ? 1 : 0;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const paintFor = (io: Io): Paint => painter(wantsColour(io.env, io.isTty));
const widthFor = (io: Io): number => Math.min(Math.max(io.columns ?? 100, 60), 120);

async function scanOptions(command: string, flags: Flags, io: Io): Promise<ScanOptions> {
  const { loadConfig } = await import('../configuration/config.js');
  const config = loadConfig(io.env, io.cwd, {
    ...(flags.state ? { state: flags.state } : {}),
    ...(flags.root !== undefined ? { rootDir: flags.root } : {}),
    ...(flags['var-file'] ? { varFiles: flags['var-file'] } : {}),
    ...(flags.region !== undefined ? { region: flags.region } : {}),
  });
  if (config.state.length === 0) {
    throw new UsageError('Say where the Terraform state is: --state <file> or --state s3://bucket/key', command);
  }
  return {
    config,
    dir: resolve(io.cwd, flags.dir ?? '.'),
    cwd: io.cwd,
    cloud: io.cloud,
    clock: io.now ? { now: io.now } : undefined,
  };
}

type Flags = ReturnType<typeof parseFlags>['flags'];

function parseFlags(command: string, args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        state: { type: 'string', multiple: true },
        dir: { type: 'string' },
        root: { type: 'string' },
        'var-file': { type: 'string', multiple: true },
        region: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    return { flags: values, extra: positionals };
  } catch (error) {
    // Node adds advice about positional arguments, which only distracts here.
    throw new UsageError(messageOf(error).split('. ')[0] ?? '', command);
  }
}

function version(): string {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  return typeof manifest === 'object' && manifest !== null && 'version' in manifest ? String(manifest.version) : '?';
}
