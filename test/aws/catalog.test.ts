import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCatalog, parseNetwork } from '../../src/aws/catalog.js';

const catalog = loadCatalog();
const dir = mkdtempSync(join(tmpdir(), 'terratrim-catalog-'));
afterAll(() => rmSync(dir, { recursive: true }));

function write(name: string, content: unknown): string {
  const path = join(dir, name);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

const spec = (vcpu: number, memoryGiB: number) => ({ vcpu, memoryGiB, network: '10 Gigabit', localStorage: false });

describe('nextSmaller', () => {
  it.each([
    ['ec2', 'm5.2xlarge', 'm5.xlarge'],
    ['ec2', 'm5.8xlarge', 'm5.4xlarge'],
    ['ec2', 'm5.large', null],
    ['ec2', 't3.large', 't3.medium'],
    ['ec2', 't3.medium', 't3.small'],
    ['ec2', 'c5n.9xlarge', 'c5n.4xlarge'],
    ['rds', 'db.m5.xlarge', 'db.m5.large'],
    ['rds', 'db.t3.medium', 'db.t3.small'],
    ['rds', 'db.r5.2xlarge.tpc1.mem2x', null],
    ['ec2', 'm5.metal', null],
    ['ec2', 'p3.8xlarge', null],
    ['ec2', 'g5g.4xlarge', null],
    ['ec2', 'db.m5.xlarge', null],
    ['ec2', 'made.up', null],
    ['ec2', 'constructor', null],
  ] as const)('%s %s -> %s', (kind, type, expected) => {
    expect(catalog.nextSmaller(kind, type)).toBe(expected);
  });

  it('prefers the same memory ratio, never grows memory, and never lands on metal or optimised variants', () => {
    const made = loadCatalog(
      write('steps.json', {
        publishedAt: 'x',
        ec2: { 'z9.big': spec(16, 64), 'z9.lean': spec(12, 24), 'z9.metal-8xl': spec(8, 32), 'z9.half': spec(8, 32) },
        rds: { 'db.r5.xlarge': spec(4, 32), 'db.r5.large': spec(2, 64), 'db.r5.large.tpc1.mem2x': spec(2, 32) },
        prices: {},
      }),
    );
    expect(made.nextSmaller('ec2', 'z9.big')).toBe('z9.half');
    expect(made.nextSmaller('rds', 'db.r5.xlarge')).toBeNull();
    expect(made.rds('db.r5.large.tpc1.mem2x')).toBeNull();
  });
});

describe('shipped catalog', () => {
  it('matches well-known sizes and us-east-1 list prices', () => {
    expect(catalog.ec2('m5.2xlarge')).toEqual({
      type: 'm5.2xlarge',
      family: 'm5',
      vcpu: 8,
      memoryGiB: 32,
      networkGbps: { value: 10, burst: true },
      networkBaselineGbps: 2.5,
      localStorage: false,
      burstable: false,
    });
    expect(catalog.ec2('m5.8xlarge')?.networkBaselineGbps).toBe(10);
    expect(catalog.ec2('r4.large')?.networkBaselineGbps).toBe(0.75);
    expect(catalog.ec2('a1.medium')?.networkBaselineGbps).toBe(0.5);
    expect(catalog.ec2('m4.large')?.networkBaselineGbps).toBeNull();
    expect(catalog.ec2('m7i-flex.large')?.burstable).toBe(true);
    expect(catalog.ec2('m5d.large')?.localStorage).toBe(true);
    expect(catalog.ec2('t3.micro')?.burstable).toBe(true);
    expect(catalog.rds('db.t4g.medium')).toMatchObject({ family: 'db.t4g', burstable: true });
    expect(catalog.ec2Hourly('us-east-1', 'm5.xlarge')).toBe(0.192);
    expect(catalog.rdsHourly('us-east-1', 'db.m5.large', 'postgres', false)).toBe(0.178);
    expect(catalog.rdsHourly('us-east-1', 'db.m5.large', 'postgres', true)).toBe(0.356);
    expect(catalog.ebs('us-east-1')).toEqual({
      gp2GiBMonth: 0.1,
      gp3GiBMonth: 0.08,
      gp3IopsMonth: 0.005,
      gp3ThroughputMonth: 0.04,
    });
  });

  it('answers null rather than guessing a price', () => {
    expect(catalog.ec2Hourly('mars-north-1', 'm5.xlarge')).toBeNull();
    expect(catalog.ec2Hourly('us-east-1', 'toString')).toBeNull();
    expect(catalog.rdsHourly('us-east-1', 'db.m5.large', 'oracle-ee', false)).toBeNull();
    expect(catalog.ebs('mars-north-1')).toBeNull();
  });
});

it.each([
  ['Up to 12500 Megabit', { value: 12.5, burst: true }],
  ['18.75 Gbps', { value: 18.75, burst: false }],
  ['12 gigabit', { value: 12, burst: false }],
  ['Low to Moderate', null],
  ['30', null],
])('parses network %s', (text, expected) => {
  expect(parseNetwork(text)).toEqual(expected);
});

it('rejects a missing, malformed or incomplete catalog', () => {
  expect(() => loadCatalog(join(dir, 'absent.json'))).toThrow(/Cannot read the instance catalog/);
  expect(() => loadCatalog(write('broken.json', '{'))).toThrow(/Cannot read the instance catalog/);
  const zero = { publishedAt: 'x', ec2: { 'm5.large': spec(0, 8) }, rds: {}, prices: {} };
  expect(() => loadCatalog(write('zero.json', zero))).toThrow(/vcpu/);
});
