/**
 * Builds data/catalog.json from AWS's public price lists (no AWS account needed).
 * Usage: node scripts/build-catalog.ts [region...]
 */
import { writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

const BASE = 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws';
const regions = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['us-east-1', 'us-west-2', 'eu-west-1', 'ap-south-1'];

type Spec = { vcpu: number; memoryGiB: number; network: string; localStorage: boolean };
const catalog = {
  publishedAt: '',
  ec2: {} as Record<string, Spec>,
  rds: {} as Record<string, Spec>,
  prices: {} as Record<
    string,
    { ec2: Record<string, number>; rds: Record<string, number>; ebs: Record<string, number> }
  >,
};

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(field);
      field = '';
    } else field += c;
  }
  out.push(field);
  return out;
}

async function* rows(service: string, region: string): AsyncGenerator<Record<string, string>> {
  const res = await fetch(`${BASE}/${service}/current/${region}/index.csv`);
  if (!res.ok || !res.body) throw new Error(`${service} ${region}: HTTP ${res.status}`);
  let header: string[] | null = null;
  for await (const line of createInterface({ input: Readable.fromWeb(res.body as never), crlfDelay: Infinity })) {
    if (!header) {
      if (line.startsWith('"Publication Date"')) {
        const at = parseCsvLine(line)[1]!;
        if (at > catalog.publishedAt) catalog.publishedAt = at;
      }
      if (line.startsWith('"SKU"')) header = parseCsvLine(line);
      continue;
    }
    if (!line.includes('"OnDemand"')) continue;
    const cells = parseCsvLine(line);
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      row[h] = cells[i] ?? '';
    });
    if (row['TermType'] === 'OnDemand') yield row;
  }
  if (!header) throw new Error(`${service} ${region}: no header`);
}

const spec = (r: Record<string, string>): Spec => ({
  vcpu: Number(r['vCPU']),
  memoryGiB: Number(r['Memory']!.replace(/,/g, '').replace(/ GiB$/, '')),
  network: r['Network Performance']!,
  localStorage: !/^EBS[ -]only$/i.test(r['Storage']!),
});

/** Refuse to publish an ambiguous price: two different values for one key is a filter bug, not a choice. */
function put(map: Record<string, number>, key: string, price: string): void {
  const value = Number(price);
  if (!(value > 0)) return;
  if (map[key] !== undefined && map[key] !== value)
    throw new Error(`conflicting price for ${key}: ${map[key]} vs ${value}`);
  map[key] = value;
}

async function ec2(region: string): Promise<void> {
  const p = catalog.prices[region]!;
  for await (const r of rows('AmazonEC2', region)) {
    if (r['Location Type'] !== 'AWS Region') continue;
    const usage = r['usageType']!;
    if (
      r['operation'] === 'RunInstances' &&
      r['Tenancy'] === 'Shared' &&
      r['CapacityStatus'] === 'Used' &&
      r['MarketOption'] === 'OnDemand' &&
      r['Operating System'] === 'Linux' &&
      /(^|-)BoxUsage(:|$)/.test(usage)
    ) {
      catalog.ec2[r['Instance Type']!] = spec(r);
      put(p.ec2, r['Instance Type']!, r['PricePerUnit']!);
    } else if (/(^|-)EBS:VolumeUsage\.gp2$/.test(usage)) put(p.ebs, 'gp2GiBMonth', r['PricePerUnit']!);
    else if (/(^|-)EBS:VolumeUsage\.gp3$/.test(usage)) put(p.ebs, 'gp3GiBMonth', r['PricePerUnit']!);
    else if (/(^|-)EBS:VolumeP-IOPS\.gp3$/.test(usage)) put(p.ebs, 'gp3IopsMonth', r['PricePerUnit']!);
    else if (/(^|-)EBS:VolumeP-Throughput\.gp3$/.test(usage)) {
      const price = Number(r['PricePerUnit']);
      put(p.ebs, 'gp3ThroughputMonth', String(/GiBps/i.test(r['Unit']!) ? price / 1024 : price));
    }
  }
}

const ENGINES: Record<string, string> = { MySQL: 'mysql', PostgreSQL: 'postgres', MariaDB: 'mariadb' };
async function rds(region: string): Promise<void> {
  const p = catalog.prices[region]!;
  for await (const r of rows('AmazonRDS', region)) {
    const engine = ENGINES[r['Database Engine']!];
    const deployment = r['Deployment Option'];
    if (!engine || r['Location Type'] !== 'AWS Region' || r['Product Family'] !== 'Database Instance') continue;
    if (deployment !== 'Single-AZ' && deployment !== 'Multi-AZ') continue;
    if (!/(^|-)(InstanceUsage|Multi-AZUsage):/.test(r['usageType']!)) continue;
    catalog.rds[r['Instance Type']!] = spec(r);
    put(p.rds, `${r['Instance Type']}|${engine}|${deployment === 'Multi-AZ' ? 'multi' : 'single'}`, r['PricePerUnit']!);
  }
}

for (const region of regions) catalog.prices[region] = { ec2: {}, rds: {}, ebs: {} };
await Promise.all(regions.flatMap((region) => [ec2(region), rds(region)]));

const sorted = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
catalog.ec2 = sorted(catalog.ec2);
catalog.rds = sorted(catalog.rds);
for (const region of regions) {
  const p = catalog.prices[region]!;
  p.ec2 = sorted(p.ec2);
  p.rds = sorted(p.rds);
  if (Object.keys(p.ebs).length !== 4) throw new Error(`${region}: incomplete EBS prices ${JSON.stringify(p.ebs)}`);
}
await writeFile(new URL('../data/catalog.json', import.meta.url), `${JSON.stringify(catalog)}\n`);
console.log(
  catalog.publishedAt,
  Object.keys(catalog.ec2).length,
  'EC2 types,',
  Object.keys(catalog.rds).length,
  'RDS classes',
);
