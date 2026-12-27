/**
 * Describes in Markdown what changed between two price catalogues. The file is one long line, so its diff says nothing.
 * Usage: node scripts/compare-catalog.ts <before.json> <after.json>
 */
import { readFile } from 'node:fs/promises';

type Prices = Record<string, number>;

export interface CatalogFile {
  publishedAt: string;
  ec2: Record<string, unknown>;
  rds: Record<string, unknown>;
  prices: Record<string, Record<string, Prices>>;
}

const MAX_LISTED = 50;

export function compareCatalogs(before: CatalogFile, after: CatalogFile): string {
  const old = flatten(before);
  const now = flatten(after);
  const changed = [...now].flatMap(([key, price]) => {
    const was = old.get(key);
    return was === undefined || was === price ? [] : [{ key, was, price }];
  });
  // Large moves first: they are the ones that may be a mistake.
  changed.sort((a, b) => Math.abs(Math.log(b.price / b.was)) - Math.abs(Math.log(a.price / a.was)));

  const sections = [
    `Rebuilt from the public AWS price lists by \`scripts/build-catalog.ts\`. Published ${after.publishedAt}, before ${before.publishedAt}.`,
    section(
      'Changed prices',
      changed.map(({ key, was, price }) => `${key}: ${was} to ${price} (${percent(was, price)})`),
    ),
    section('Removed prices', missing(old, now)),
    section('New prices', missing(now, old)),
    section('Changed sizes', [...changedSpecs('ec2', before, after), ...changedSpecs('rds', before, after)]),
  ].filter((text) => text !== '');
  if (sections.length === 1) sections.push('No price or size changed.');
  return `${sections.join('\n\n')}\n`;
}

function flatten({ prices }: CatalogFile): Map<string, number> {
  return new Map(
    Object.entries(prices).flatMap(([region, services]) =>
      Object.entries(services).flatMap(([service, own]) =>
        Object.entries(own).map(([key, price]): [string, number] => [`${region} ${service} ${key}`, price]),
      ),
    ),
  );
}

function missing(from: Map<string, number>, other: Map<string, number>): string[] {
  return [...from.keys()].filter((key) => !other.has(key));
}

/** A type whose vCPU, memory or network figures differ. New and removed types already show up in the prices. */
function changedSpecs(service: 'ec2' | 'rds', before: CatalogFile, after: CatalogFile): string[] {
  return Object.entries(after[service]).flatMap(([type, spec]) => {
    const was = before[service][type];
    if (was === undefined || JSON.stringify(was) === JSON.stringify(spec)) return [];
    return [`${service} ${type}: ${JSON.stringify(was)} to ${JSON.stringify(spec)}`];
  });
}

function percent(was: number, price: number): string {
  const change = (price / was - 1) * 100;
  return `${change > 0 ? '+' : ''}${change.toFixed(1)}%`;
}

function section(title: string, items: string[]): string {
  if (items.length === 0) return '';
  const rest = items.length - MAX_LISTED;
  const lines = items.slice(0, MAX_LISTED).map((item) => `- ${item}`);
  if (rest > 0) lines.push(`- and ${rest} more`);
  return `## ${title} (${items.length})\n\n${lines.join('\n')}`;
}

if (import.meta.main) {
  const [before, after] = process.argv.slice(2);
  if (before === undefined || after === undefined) {
    throw new Error('Usage: node scripts/compare-catalog.ts <before.json> <after.json>');
  }
  const read = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as CatalogFile;
  process.stdout.write(compareCatalogs(await read(before), await read(after)));
}
