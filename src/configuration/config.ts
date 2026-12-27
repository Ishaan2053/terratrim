import { readFileSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { z } from 'zod';
import type { WorkflowOptions } from '../changes/changes.module-definition.js';
import type { ChangeState } from '../core/lifecycle.js';
import { HOUR_MS } from '../core/time.js';
import type { GitHubCredentials } from '../github/auth.js';

type Env = Readonly<Record<string, string | undefined>>;

const WEEK_MINUTES = 7 * 24 * 60;

/** What a webhook can be told about: somebody should look at the change, or it has its result. */
const NOTIFIABLE_STATES = [
  'pr_open',
  'regressed',
  'revert_open',
  'verified',
  'inconclusive',
  'stalled',
] as const satisfies readonly ChangeState[];

// Messages are written out here because they must never contain the value: people paste tokens into the wrong place.
const whole = (min: number, max: number) => {
  const error = `must be a whole number from ${min} to ${max}`;
  return z.int({ error }).min(min, { error }).max(max, { error });
};
const text = z.string({ error: 'must be text' }).trim().min(1, { error: 'must not be empty' });
const insideRepo = text.refine(
  (path) => !/^([/\\]|[a-z]:)/i.test(path) && !posix.normalize(path.replaceAll('\\', '/')).startsWith('..'),
  { error: 'must be a path inside the repository' },
);
/** Text that is no URL at all is reported by the schema itself. */
function isPlainUrl(text: string): boolean {
  if (!URL.canParse(text)) return true;
  const { username, password, search, hash } = new URL(text);
  return !(username || password || search || hash);
}
const list = <T extends z.ZodType>(item: T) => z.array(item, { error: 'must be a list' });

const schema = z
  .strictObject({
    /** Kept as one string in the file and environment: `owner/name`. */
    repo: text
      .regex(/^[\w.-]+\/[\w.-]+$/, { error: 'must look like owner/name' })
      .transform((slug) => ({ owner: slug.split('/')[0]!, name: slug.split('/')[1]! }))
      .nullable()
      .default(null),
    baseBranch: text.default('main'),
    githubUrl: z
      .url({ protocol: /^https?$/, error: 'must be an http or https URL' })
      // The URL is quoted in errors, and so in the log.
      .refine(isPlainUrl, { error: 'must not contain credentials, a query or a fragment' })
      .nullable()
      .default(null),
    rootDir: insideRepo.default('.'),
    varFiles: list(insideRepo).default([]),
    state: list(
      text.refine((at) => !at.startsWith('s3:') || /^s3:\/\/[^/]+\/.+$/.test(at), {
        error: 'must be a file path or s3://bucket/key',
      }),
    ).default([]),
    region: text
      .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, { error: 'must be an AWS region such as us-east-1' })
      .default('us-east-1'),
    database: text.default('terratrim.db'),
    host: text.default('127.0.0.1'),
    port: whole(0, 65_535).default(3000),
    allowedHosts: list(
      text
        .toLowerCase()
        .regex(/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/, { error: 'must be a host name without scheme or port' }),
    ).default([]),
    dryRun: z.boolean({ error: 'must be true or false' }).default(true),
    maxOpenPrs: whole(1, 100).default(3),
    minMonthlySavingUsd: z.number({ error: 'must be a number' }).min(0, { error: 'must not be negative' }).default(5),
    /** CloudWatch keeps five-minute data for 63 days. */
    lookbackDays: whole(14, 62).default(21),
    /** CloudWatch only has one-minute data for 15 days, and EC2 reports every five minutes by default. */
    periodSeconds: whole(300, 3600)
      .refine((seconds) => seconds % 300 === 0, { error: 'must be a multiple of 300' })
      .default(300),
    soakHours: whole(1, 24 * 60).default(7 * 24),
    watchDeadlineHours: whole(1, 24 * 60).default(14 * 24),
    deployDeadlineHours: whole(1, 24 * 60).default(14 * 24),
    scanIntervalMinutes: whole(5, WEEK_MINUTES).default(24 * 60),
    advanceIntervalMinutes: whole(1, WEEK_MINUTES).default(5),
    webhookFormat: z.enum(['json', 'slack'], { error: 'must be json or slack' }).default('json'),
    webhookStates: list(z.enum(NOTIFIABLE_STATES, { error: `must be one of ${NOTIFIABLE_STATES.join(', ')}` }))
      .min(1, { error: 'must name at least one state' })
      .default([...NOTIFIABLE_STATES]),
  })
  .refine((c) => c.watchDeadlineHours > c.soakHours, {
    path: ['watchDeadlineHours'],
    error: 'must be longer than soakHours, or nothing could ever be verified',
  });

export type AppConfig = z.output<typeof schema>;

const NUMBERS = new Set<string>([
  'port',
  'maxOpenPrs',
  'minMonthlySavingUsd',
  'lookbackDays',
  'periodSeconds',
  'soakHours',
  'watchDeadlineHours',
  'deployDeadlineHours',
  'scanIntervalMinutes',
  'advanceIntervalMinutes',
]);
const LISTS = new Set<string>(['varFiles', 'state', 'allowedHosts', 'webhookStates']);

/** `maxOpenPrs` -> `TERRATRIM_MAX_OPEN_PRS`. */
export const variableFor = (key: string): string => `TERRATRIM_${key.replace(/[A-Z]/g, '_$&').toUpperCase()}`;

/**
 * Environment over `terratrim.json` over defaults. `overrides` are command-line flags and win over both.
 * Throws one error that lists every problem.
 */
export function loadConfig(env: Env, cwd: string, overrides: Record<string, unknown> = {}): AppConfig {
  const { path, content } = readConfigFile(env, cwd);
  const fromEnv: Record<string, unknown> = {};
  for (const key of Object.keys(schema.shape)) {
    const raw = env[variableFor(key)]?.trim();
    if (raw) fromEnv[key] = parseVariable(key, raw);
  }
  if (!('region' in fromEnv) && !('region' in content)) {
    const region = env['AWS_REGION'] || env['AWS_DEFAULT_REGION'];
    if (region) fromEnv['region'] = region;
  }

  const result = schema.safeParse({ ...content, ...fromEnv, ...overrides });
  if (result.success) return result.data;
  const problems = result.error.issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') return issue.keys.map((key) => `${path}: unknown setting "${key}"`);
    const key = String(issue.path[0] ?? '');
    const where = key in overrides ? 'command line' : key in fromEnv ? variableFor(key) : path;
    return [`${where}: ${issue.path.join('.')} ${issue.message}`];
  });
  throw new Error(`Invalid configuration\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
}

export function workflowOptions(config: AppConfig): WorkflowOptions {
  return {
    rootDir: config.rootDir,
    varFiles: config.varFiles,
    fallbackRegion: config.region,
    lookbackDays: config.lookbackDays,
    periodSeconds: config.periodSeconds,
    soakMs: config.soakHours * HOUR_MS,
    watchDeadlineMs: config.watchDeadlineHours * HOUR_MS,
    deployDeadlineMs: config.deployDeadlineHours * HOUR_MS,
    maxOpenPrs: config.maxOpenPrs,
    dryRun: config.dryRun,
    minMonthlySavingUsd: config.minMonthlySavingUsd,
  };
}

export type ServiceConfig = AppConfig & { repo: NonNullable<AppConfig['repo']> };

export interface ServiceSettings {
  config: ServiceConfig;
  credentials: GitHubCredentials;
  apiToken: string | null;
  /** Null if nobody is to be notified. */
  webhook: WebhookSettings | null;
}

export interface WebhookSettings {
  /** A secret: whoever knows it can post. Never log it. */
  url: string;
  /** The key that signs. Null sends unsigned. */
  secret: Buffer | null;
}

/** Everything `serve` needs. Checked before Nest is loaded, so that a mistake is answered at once and in plain words. */
export function loadServiceSettings(env: Env, cwd: string): ServiceSettings {
  const config = loadConfig(env, cwd);
  const { repo, state } = config;
  if (!repo || state.length === 0) {
    const missing = [
      ...(repo ? [] : ['  - repo (TERRATRIM_REPO): the GitHub repository, as owner/name']),
      ...(state.length > 0 ? [] : ['  - state (TERRATRIM_STATE): Terraform state files or s3://bucket/key']),
      ...(hasCredentials(env) ? [] : ['  - GITHUB_TOKEN, or the variables of a GitHub App: only from the environment']),
    ];
    throw new Error(
      `Missing configuration\n${missing.join('\n')}\nSet the variables, or put repo and state in terratrim.json. See docs/configuration.md`,
    );
  }
  return {
    config: { ...config, repo },
    credentials: loadCredentials(env, cwd),
    apiToken: loadApiToken(env),
    webhook: loadWebhook(env),
  };
}

/** From the environment only, like the other credentials, and kept out of `AppConfig` so that few providers can see it. */
export function loadApiToken(env: Env): string | null {
  const token = env['TERRATRIM_API_TOKEN']?.trim();
  if (!token) return null;
  // Nothing slows down guessing, so the token has to be long. The characters are those a bearer token may have.
  if (!/^[\w.~+/-]{32,}=*$/.test(token)) {
    throw new Error('TERRATRIM_API_TOKEN must have at least 32 letters, digits or -._~+/ characters');
  }
  return token;
}

/** From the environment only: the address of an incoming webhook is all that it takes to post there. */
export function loadWebhook(env: Env): WebhookSettings | null {
  const url = env['TERRATRIM_WEBHOOK_URL']?.trim();
  const secret = env['TERRATRIM_WEBHOOK_SECRET']?.trim();
  if (!url) {
    if (secret) throw new Error('TERRATRIM_WEBHOOK_SECRET is set but TERRATRIM_WEBHOOK_URL is not');
    return null;
  }
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('TERRATRIM_WEBHOOK_URL must be an http or https URL without a user name or password');
  }
  if (!secret) return { url, secret: null };
  // The form that Standard Webhooks libraries expect. Buffer.from would quietly skip what is not base64.
  const encoded = secret.replace(/^whsec_/, '');
  const key = Buffer.from(encoded, 'base64');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || key.length < 24) {
    throw new Error(
      'TERRATRIM_WEBHOOK_SECRET must be at least 24 bytes in base64, as `openssl rand -base64 32` prints',
    );
  }
  return { url, secret: key };
}

const hasCredentials = (env: Env): boolean => Boolean(env['GITHUB_TOKEN']?.trim() || env['GITHUB_APP_ID']?.trim());

/** Credentials come from the environment only, so that they never end up in a committed file. */
export function loadCredentials(env: Env, cwd: string): GitHubCredentials {
  const token = env['GITHUB_TOKEN']?.trim();
  if (token) return { token };
  const appId = env['GITHUB_APP_ID']?.trim();
  if (!appId) {
    throw new Error(
      'No GitHub credentials. Set GITHUB_TOKEN, or GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY_FILE',
    );
  }
  const installationId = env['GITHUB_APP_INSTALLATION_ID']?.trim();
  if (!installationId) throw new Error('GITHUB_APP_ID is set but GITHUB_APP_INSTALLATION_ID is not');
  // Many secret stores and .env files cannot hold a line break, so keys often arrive with a literal \n.
  let privateKey = env['GITHUB_APP_PRIVATE_KEY']?.replaceAll('\\n', '\n');
  const keyFile = env['GITHUB_APP_PRIVATE_KEY_FILE']?.trim();
  if (!privateKey && keyFile) {
    try {
      privateKey = readFileSync(resolve(cwd, keyFile), 'utf8');
    } catch {
      throw new Error('Cannot read the file named by GITHUB_APP_PRIVATE_KEY_FILE');
    }
  }
  if (!privateKey) {
    throw new Error('GITHUB_APP_ID is set but neither GITHUB_APP_PRIVATE_KEY nor GITHUB_APP_PRIVATE_KEY_FILE is');
  }
  return { appId, installationId, privateKey };
}

function readConfigFile(env: Env, cwd: string): { path: string; content: Record<string, unknown> } {
  const named = env['TERRATRIM_CONFIG']?.trim();
  const path = named || 'terratrim.json';
  let raw: string;
  try {
    raw = readFileSync(resolve(cwd, path), 'utf8');
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    if (missing && !named) return { path, content: {} };
    throw new Error(`Cannot read the configuration file ${path}`);
  }
  let content: unknown;
  try {
    content = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    // The parser's own message quotes the file.
    throw new Error(`${path} is not valid JSON`);
  }
  if (typeof content !== 'object' || content === null || Array.isArray(content)) {
    throw new Error(`${path} must contain a JSON object`);
  }
  return { path, content: content as Record<string, unknown> };
}

/** Anything that does not convert is passed on as text, and the schema then rejects it. */
function parseVariable(key: string, raw: string): unknown {
  if (LISTS.has(key)) {
    return raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (NUMBERS.has(key)) return /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  if (key === 'dryRun') return raw === 'true' ? true : raw === 'false' ? false : raw;
  return raw;
}
