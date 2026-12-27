import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Io, runCli } from '../../src/cli/cli.js';
import type { ScanReport } from '../../src/cli/scan-report.js';
import type { Cloud } from '../../src/core/ports.js';
import { loadShop, SHOP_DIR, SimWorld } from '../../src/sim/world.js';
import { FakeAws } from '../support/fake-aws.js';

const root = join(import.meta.dirname, '../..');
const world = new SimWorld(await loadShop());
// The SDK stamps requests with the real time, so the pretend account has to live in the present.
world.clock.advance(Date.now() - world.clock.now());

async function run(args: string[], options: Partial<Io> = {}) {
  let out = '';
  let err = '';
  const code = await runCli(args, {
    env: {},
    cwd: SHOP_DIR,
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    isTty: false,
    columns: 100,
    now: () => world.clock.now(),
    cloud: world.account.cloud,
    ...options,
  });
  return { code, out, err };
}
const SCAN = ['scan', '--state', 'terraform.tfstate'];
const FINDINGS = [
  ['aws_db_instance.orders'],
  ['aws_instance.api'],
  ['module.service["checkout"].aws_instance.this', 'module.service["search"].aws_instance.this'],
  ['aws_ebs_volume.uploads'],
];

describe('commands', () => {
  it('explains itself', async () => {
    expect(await run(['--help'])).toMatchObject({ code: 0, out: expect.stringContaining('terratrim demo') });
    expect(await run(['--version'])).toMatchObject({ code: 0, out: '0.1.0\n' });
    for (const command of ['demo', 'scan', 'serve']) {
      expect(await run([command, '--help'])).toMatchObject({ code: 0, out: expect.stringContaining('Usage:') });
    }
  });

  it.each([[[]], [['scna']], [['constructor']], [['scan']], [['scan', '--nope']], [['demo', 'extra']]])(
    'exits with 2 on wrong usage: %j',
    async (args) => {
      expect((await run(args)).code).toBe(2);
    },
  );

  it('lists what serve is missing instead of starting', async () => {
    const { code, err } = await run(['serve']);
    expect(code).toBe(1);
    expect(err).toMatch(/TERRATRIM_REPO[\s\S]*TERRATRIM_STATE/);
  });
});

describe('scan', { timeout: 30_000 }, () => {
  it('prints findings with diffs, and what it left alone', async () => {
    const { code, out } = await run(SCAN);
    expect(code).toBe(0);
    expect(out).toContain('4 findings, about $756.13 a month');
    expect(out).toContain('-  api_size = "c6i.4xlarge"\n  +  api_size = "c6i.2xlarge"');
    expect(out).toContain('aws_instance.ci (missing-memory-metric)');
    expect(out).not.toContain('\u001b[');
  });

  it('prints the same as JSON, without anything from the state that is not needed', async () => {
    const { out } = await run([...SCAN, '--json']);
    const report: ScanReport = JSON.parse(out);
    expect(report.findings.map(({ addresses }) => addresses)).toEqual(FINDINGS);
    expect(report.refusals).toHaveLength(5);
    expect(report.errors).toEqual([]);
    expect(out).not.toContain('not-a-real-password');
  });

  it('reads a root module inside a larger repository', async () => {
    const { out } = await run(['scan', '--state', 'terraform.tfstate', '--dir', '..', '--root', 'shop', '--json']);
    const report: ScanReport = JSON.parse(out);
    expect(report.findings.map(({ addresses }) => addresses)).toEqual(FINDINGS);
    expect(report.findings[1]?.diff).toContain('+++ b/shop/locals.tf');
  });

  it('keeps failures apart from refusals, and fails only if nothing could be checked', async () => {
    const failing = (fails: (address: string) => boolean): Cloud => ({
      ...world.account.cloud,
      tags: async (resource) => {
        if (fails(resource.address)) throw new Error('AccessDenied \u001b[2J');
        return {};
      },
    });
    const some = await run(SCAN, { cloud: failing((address) => address === 'aws_instance.ci') });
    expect(some.code).toBe(0);
    expect(some.out).toMatch(/Could not be checked\n {2}aws_instance\.ci\n/);
    expect(some.out).not.toContain('\u001b');
    const all = await run(SCAN, { cloud: failing(() => true) });
    expect(all.code).toBe(1);
    expect(all.out).not.toContain('No savings found');
    expect(all.err).toContain('AWS credentials');
  });

  it('reports an unreadable state without a stack trace', async () => {
    const { code, err } = await run(['scan', '--state', 'missing.tfstate']);
    expect(code).toBe(1);
    expect(err).toMatch(/^Cannot read Terraform state .*missing\.tfstate: ENOENT\n$/);
  });
});

describe('over the AWS wire formats', { timeout: 60_000 }, () => {
  const aws = new FakeAws(world, {
    '/state-bucket/shop/terraform.tfstate': readFileSync(join(SHOP_DIR, 'terraform.tfstate'), 'utf8'),
  });
  let env: Record<string, string>;
  beforeAll(async () => {
    env = {
      AWS_ENDPOINT_URL: await aws.listen(),
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_REGION: 'us-east-1',
    };
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(() => aws.close());
  const args = ['scan', '--state', 's3://state-bucket/shop/terraform.tfstate', '--json'];

  const check = (out: string) => {
    const report: ScanReport = JSON.parse(out);
    expect(report.errors).toEqual([]);
    expect(report.findings.map(({ addresses }) => addresses)).toEqual(FINDINGS);
    expect(report.refusals.map(({ code }) => code).sort()).toEqual([
      'already-right-sized',
      'burstable',
      'ignored-by-lifecycle',
      'missing-memory-metric',
      'untraceable-expression',
    ]);
  };

  it('finds the same through the real SDK, using only the calls in the IAM policy', async () => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const { code, out, err } = await run(args, { cloud: undefined });
    expect({ code, err }).toEqual({ code: 0, err: '' });
    check(out);
    expect([...aws.calls].sort()).toEqual([
      'DescribeDBInstances',
      'DescribeInstances',
      'DescribeVolumes',
      'GetMetricData',
      'GetObject',
      'ListMetrics',
    ]);
  });

  it.skipIf(!builtAfterSource())('works from the built command (needs an up to date `npm run build`)', async () => {
    const { code, out, err } = await spawnBuilt(args, env);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    check(out);
  });
});

function builtAfterSource(): boolean {
  const main = join(root, 'dist/main.js');
  if (!existsSync(main)) return false;
  const src = join(root, 'src');
  const newest = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .reduce((latest, file) => Math.max(latest, statSync(join(src, file)).mtimeMs), 0);
  return statSync(main).mtimeMs > newest;
}

function spawnBuilt(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = spawn(process.execPath, [join(root, 'dist/main.js'), ...args], {
      cwd: SHOP_DIR,
      env: { ...process.env, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => done({ code, out, err }));
  });
}
