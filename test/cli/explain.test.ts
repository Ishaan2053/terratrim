import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/cli.js';
import type { Explanation } from '../../src/cli/explanation.js';
import type { Cloud } from '../../src/core/ports.js';
import { loadShop, SHOP_DIR, SimWorld } from '../../src/sim/world.js';

const world = new SimWorld(await loadShop());

async function explain(args: string[], cloud: Cloud = world.account.cloud) {
  let out = '';
  let err = '';
  const code = await runCli(['explain', '--state', 'terraform.tfstate', ...args], {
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
    cloud,
  });
  return { code, out, err };
}
const lineOf = (file: string, text: string) =>
  readFileSync(`${SHOP_DIR}/${file}`, 'utf8')
    .slice(0, readFileSync(`${SHOP_DIR}/${file}`, 'utf8').indexOf(text))
    .split('\n').length;

describe('explain', { timeout: 30_000 }, () => {
  it('shows the evidence, the trail and the edit behind a change', async () => {
    const { code, out } = await explain(['aws_instance.api']);
    expect(code).toBe(0);
    expect(out).toContain('Would change: instance_type c6i.4xlarge -> c6i.2xlarge, saves about $248.20 a month');
    expect(out).toMatch(/Evidence\n {4}CPU.*limit/);
    expect(out).toMatch(/1\. main\.tf:\d+ .*instance_type\n {4}2\. locals\.tf:3 .*local\.api_size/);
    expect(out).toContain('+  api_size = "c6i.2xlarge"');
  });

  it('names what changes together, and forgives quotes that the shell removed', async () => {
    const { out } = await explain(['module.service[checkout].aws_instance.this']);
    expect(out).toMatch(/^module\.service\["checkout"\]\.aws_instance\.this\n/);
    expect(out).toContain('saves about $140.16 a month together');
    expect(out).toMatch(/Changes together with\n {4}module\.service\["search"\]\.aws_instance\.this/);
  });

  it('says why a resource is left alone, where its size is set and what would help', async () => {
    const { code, out } = await explain(['aws_instance.ci']);
    expect(code).toBe(0);
    expect(out).toContain('Left alone: missing-memory-metric');
    expect(out).toMatch(/What you can do\n {4}.*CloudWatch agent/);
    const line = lineOf('main.tf', '"m6i.2xlarge"\n\n  tags = merge(local.tags, { Name = "shop-ci" })');
    expect(out).toContain(`1. main.tf:${line} `);
  });

  it('shows the evidence for a change that the source does not allow', async () => {
    const { out } = await explain(['aws_instance.reports']);
    expect(out).toContain('Left alone: untraceable-expression');
    expect(out).toContain('The measurements support instance_type m6i.2xlarge -> ');
    expect(out).toMatch(/Evidence\n {4}CPU/);
    expect(out).toContain('Cannot follow');
  });

  it('prints the same as JSON', async () => {
    const { out } = await explain(['aws_instance.ci', '--json']);
    const explanation: Explanation = JSON.parse(out);
    expect(explanation).toMatchObject({
      address: 'aws_instance.ci',
      outcome: 'left-alone',
      reason: { code: 'missing-memory-metric' },
      trail: [{ file: 'main.tf' }],
    });
  });

  it('fails when the resource could not be checked', async () => {
    const broken: Cloud = {
      ...world.account.cloud,
      tags: async () => {
        throw new Error('AccessDenied');
      },
    };
    const { code, out } = await explain(['aws_instance.ci'], broken);
    expect(code).toBe(1);
    expect(out).toMatch(/Could not be checked\n.*AccessDenied/);
  });

  it('suggests addresses for one that is not in the state, without reading any metric', async () => {
    const untouched: Cloud = { ...world.account.cloud, metrics: () => Promise.reject(new Error('called')) };
    const { code, err } = await explain(['aws_instance.apii'], untouched);
    expect(code).toBe(1);
    expect(err).toContain('"aws_instance.apii" is not');
    expect(err).toContain('  aws_instance.api\n');
    expect(err).not.toContain('called');
  });

  it.each([[[]], [['a', 'b']]])('needs exactly one address, not %j', async (args) => {
    expect((await explain(args)).code).toBe(2);
  });
});
