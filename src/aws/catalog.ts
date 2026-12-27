import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Catalog, EbsPrices, InstanceSpec } from '../core/ports.js';
import { networkBaseline } from './network-baseline.js';

const positive = z.number().positive();
const spec = z.object({ vcpu: positive, memoryGiB: positive, network: z.string(), localStorage: z.boolean() });
const catalogFile = z.object({
  publishedAt: z.string().min(1),
  ec2: z.record(z.string(), spec),
  rds: z.record(z.string(), spec),
  prices: z.record(
    z.string(),
    z.object({
      ec2: z.record(z.string(), positive),
      rds: z.record(z.string(), positive),
      ebs: z.object({
        gp2GiBMonth: positive,
        gp3GiBMonth: positive,
        gp3IopsMonth: positive,
        gp3ThroughputMonth: positive,
      }),
    }),
  ),
});

interface RegionPrices {
  ec2: Map<string, number>;
  rds: Map<string, number>;
  ebs: EbsPrices;
}

// src/aws and dist/aws are equally deep, so this resolves from both.
const DEFAULT_PATH = fileURLToPath(new URL('../../data/catalog.json', import.meta.url));

const EC2_TYPE = /^[a-z0-9-]+\.[a-z0-9-]+$/;
// Rejects optimised variants such as db.r5.2xlarge.tpc1.mem2x, whose memory is not what the size name implies.
const RDS_CLASS = /^db\.[a-z0-9-]+\.[a-z0-9-]+$/;
// The price list does not say how many accelerators a size has, so a step down could silently drop some.
const ACCELERATED = /^(p|g|gr|inf|trn|dl|vt|f)\d/;

// Flex types promise only 40% of each vCPU, and more most of the time: https://aws.amazon.com/ec2/instance-types/m7i/
const BURSTABLE = /^(db\.)?t\d|-flex$/;

export function loadCatalog(path: string = DEFAULT_PATH): Catalog {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the instance catalog at ${path}`, { cause: error });
  }
  const parsed = catalogFile.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid instance catalog at ${path}:\n${z.prettifyError(parsed.error)}`);
  return build(parsed.data);
}

function build(file: z.infer<typeof catalogFile>): Catalog {
  const specs = { ec2: specMap(file.ec2, EC2_TYPE), rds: specMap(file.rds, RDS_CLASS) };
  const prices = new Map<string, RegionPrices>(
    Object.entries(file.prices).map(([region, p]) => [
      region,
      { ec2: new Map(Object.entries(p.ec2)), rds: new Map(Object.entries(p.rds)), ebs: p.ebs },
    ]),
  );

  return {
    publishedAt: file.publishedAt,
    ec2: (type) => specs.ec2.get(type) ?? null,
    rds: (instanceClass) => specs.rds.get(instanceClass) ?? null,
    nextSmaller: (kind, type) => nextSmaller(specs[kind], type),
    ec2Hourly: (region, type) => prices.get(region)?.ec2.get(type) ?? null,
    rdsHourly: (region, instanceClass, engine, multiAz) =>
      prices.get(region)?.rds.get(`${instanceClass}|${engine}|${multiAz ? 'multi' : 'single'}`) ?? null,
    ebs: (region) => prices.get(region)?.ebs ?? null,
  };
}

function specMap(source: Record<string, z.infer<typeof spec>>, valid: RegExp): Map<string, InstanceSpec> {
  const out = new Map<string, InstanceSpec>();
  for (const [type, s] of Object.entries(source)) {
    if (!valid.test(type)) continue;
    const family = type.slice(0, type.lastIndexOf('.'));
    const network = parseNetwork(s.network);
    out.set(type, {
      type,
      family,
      vcpu: s.vcpu,
      memoryGiB: s.memoryGiB,
      networkGbps: network,
      networkBaselineGbps: network && !network.burst ? network.value : networkBaseline(type),
      localStorage: s.localStorage,
      burstable: BURSTABLE.test(family),
    });
  }
  return out;
}

/** The price list mixes "10 Gigabit", "Up to 12500 Megabit", "25 Gbps", "Moderate" and bare numbers. */
export function parseNetwork(text: string): InstanceSpec['networkGbps'] {
  const match = /^(up to )?(\d+(?:\.\d+)?)\s*(gigabit|gbps|megabit|mbps)$/i.exec(text.trim());
  if (!match) return null;
  const amount = Number(match[2]);
  return { value: /^m/i.test(match[3]!) ? amount / 1000 : amount, burst: match[1] !== undefined };
}

const isMetal = (s: InstanceSpec): boolean => s.type.slice(s.family.length + 1).startsWith('metal');
const ratio = (s: InstanceSpec): number => s.memoryGiB / s.vcpu;

function nextSmaller(specs: Map<string, InstanceSpec>, type: string): string | null {
  const current = specs.get(type);
  if (!current || isMetal(current) || ACCELERATED.test(current.family)) return null;
  const smaller = [...specs.values()]
    .filter(
      (s) =>
        s.family === current.family &&
        !isMetal(s) &&
        s.vcpu <= current.vcpu &&
        s.memoryGiB <= current.memoryGiB &&
        (s.vcpu < current.vcpu || s.memoryGiB < current.memoryGiB),
    )
    .sort((a, b) => b.vcpu - a.vcpu || b.memoryGiB - a.memoryGiB);
  const next = smaller.find((s) => Math.abs(ratio(s) - ratio(current)) < 1e-9) ?? smaller[0];
  return next?.type ?? null;
}
