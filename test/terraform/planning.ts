import type { AttributeChange, FileSet, ManagedResource, Recommendation } from '../../src/core/types.js';
import { applyEdits } from '../../src/terraform/edit.js';
import { fileSet } from '../../src/terraform/files.js';
import { planEdits } from '../../src/terraform/trace.js';

export const BIG = 'm5.xlarge';
export const SMALL = 'm5.large';
const resize: AttributeChange[] = [{ attribute: 'instance_type', from: BIG, to: SMALL }];
const KINDS = { aws_instance: 'ec2', aws_db_instance: 'rds', aws_ebs_volume: 'ebs' } as const;

export function resource(
  address: string,
  attributes: Record<string, unknown> = { instance_type: BIG },
): ManagedResource {
  const parts = address.replace(/\[[^\]]*\]/g, '').split('.');
  const name = parts.pop() ?? '';
  const type = parts.pop() as keyof typeof KINDS;
  const modulePath = parts.filter((_, i) => i % 2 === 1);
  return { address, modulePath, type, name, kind: KINDS[type], id: `id:${address}`, region: 'us-east-1', attributes };
}

export const recommend = (r: ManagedResource, changes = resize): Recommendation => ({
  resource: r,
  changes,
  monthlySavingUsd: 1,
  evidence: [],
  caveats: [],
  guards: [],
});

export function mainAttribute({ kind }: ManagedResource): string {
  return { ec2: 'instance_type', rds: 'instance_class', ebs: 'size' }[kind];
}

/** A change like the ones that the rules propose. Only sizes of volumes would not be changed. */
export function changesFor(resource: ManagedResource): AttributeChange[] {
  if (resource.attributes['type'] === 'gp2') {
    return [
      { attribute: 'type', from: 'gp2', to: 'gp3' },
      { attribute: 'iops', from: null, to: 3000 },
      { attribute: 'throughput', from: null, to: 125 },
    ];
  }
  if (resource.attributes['type'] === 'gp3' && Number(resource.attributes['iops']) > 3000) {
    return [
      { attribute: 'iops', from: Number(resource.attributes['iops']), to: 3000 },
      { attribute: 'throughput', from: Number(resource.attributes['throughput']), to: 125 },
    ];
  }
  const attribute = mainAttribute(resource);
  const from = resource.attributes[attribute];
  if (typeof from === 'number') return [{ attribute, from, to: from + 1000 }];
  return typeof from === 'string' && from.includes('xlarge')
    ? [{ attribute, from, to: from.replace('xlarge', 'large') }]
    : [];
}

interface Options {
  change?: string[] | Recommendation[];
  others?: ManagedResource[];
  rootDir?: string;
  varFiles?: string[];
  details?: Pick<FileSet, 'unread' | 'repository'>;
}

export function run(source: string | Record<string, string>, options: Options = {}) {
  const files = fileSet(Object.entries(typeof source === 'string' ? { 'main.tf': source } : source), options.details);
  const recommendations = (options.change ?? ['aws_instance.web']).map((c) =>
    typeof c === 'string' ? recommend(resource(c)) : c,
  );
  const resources = [...recommendations.map((r) => r.resource), ...(options.others ?? [])];
  const { rootDir = '.', varFiles = [] } = options;
  const out = planEdits({ files, rootDir, varFiles, resources, recommendations });
  return { ...out, after: out.plans.map((p) => Object.fromEntries(applyEdits(files, p.plan.edits))) };
}

export const codes = (out: ReturnType<typeof run>) => out.refusals.map((r) => r.code);
export const web = (value: string, extra = '') =>
  `resource "aws_instance" "web" {\n  ami = "x"\n  instance_type = ${value}\n${extra}}\n`;
export const variable = (value?: string, name = 'size') =>
  `variable "${name}" {\n${value === undefined ? '' : `  default = ${value}\n`}}\n`;
export const big = `"${BIG}"`;
export const small = `"${SMALL}"`;
