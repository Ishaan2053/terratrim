import { z } from 'zod';
import type { ManagedResource, ResourceKind } from '../core/types.js';
import { ROOT_BLOCK, sourceName } from './root-volume.js';

const COMMON = ['arn', 'availability_zone', 'tags', 'tags_all'];

/** State holds passwords and user data, so attributes are copied by name and never wholesale. */
const TYPES: Record<ManagedResource['type'], { kind: ResourceKind; attributes: string[] }> = {
  aws_instance: {
    kind: 'ec2',
    attributes: [
      ...COMMON,
      'instance_type',
      'ami',
      'tenancy',
      'host_id',
      'ebs_optimized',
      'instance_state',
      'instance_lifecycle',
      'spot_instance_request_id',
      'cpu_core_count',
      'cpu_threads_per_core',
      'placement_group',
      'outpost_arn',
    ],
  },
  aws_db_instance: {
    kind: 'rds',
    attributes: [
      ...COMMON,
      'identifier',
      'instance_class',
      'engine',
      'engine_version',
      'license_model',
      'multi_az',
      'allocated_storage',
      'max_allocated_storage',
      'storage_type',
      'iops',
      'storage_throughput',
      'replicate_source_db',
      'parameter_group_name',
      'apply_immediately',
    ],
  },
  aws_ebs_volume: {
    kind: 'ebs',
    attributes: [...COMMON, 'type', 'size', 'iops', 'throughput', 'encrypted', 'multi_attach_enabled', 'outpost_arn'],
  },
};

const header = z.looseObject({ version: z.number() });

const instance = z.looseObject({
  index_key: z.union([z.string(), z.number()]).nullish(),
  deposed: z.string().nullish(),
  attributes: z.record(z.string(), z.unknown()).nullish(),
  sensitive_attributes: z.array(z.unknown()).nullish(),
});

const resource = z.looseObject({
  module: z.string().optional(),
  mode: z.string(),
  type: z.string(),
  name: z.string(),
  // Only parsed for the types we manage: other resources must not be able to break a scan.
  instances: z.unknown(),
});

const state = z.looseObject({ resources: z.array(resource).nullish() });

export function parseState(doc: unknown, fallbackRegion: string): ManagedResource[] {
  const head = header.safeParse(doc);
  if (!head.success) throw new Error('Not a Terraform state document: it has no numeric "version"');
  if (head.data.version !== 4) {
    throw new Error(`Unsupported Terraform state version ${head.data.version}: only version 4 can be read`);
  }

  const found: ManagedResource[] = [];
  for (const entry of check(state, doc, 'Terraform state').resources ?? []) {
    if (entry.mode !== 'managed' || !isSupported(entry.type)) continue;
    const { kind, attributes: allowed } = TYPES[entry.type];
    const base = `${entry.module ? `${entry.module}.` : ''}${entry.type}.${entry.name}`;
    const modulePath = entry.module ? moduleNames(entry.module) : [];

    for (const item of check(z.array(instance), entry.instances ?? [], base)) {
      // A deposed object is a leftover of a replacement. Its address belongs to the new object.
      if (item.deposed || !item.attributes) continue;
      const all = item.attributes;
      const id = text(kind === 'rds' ? (all['identifier'] ?? all['id']) : all['id']);
      if (!id) continue;
      const hidden = sensitiveNames(item.sensitive_attributes ?? []);
      const managed: ManagedResource = {
        address: base + indexSuffix(item.index_key),
        modulePath,
        type: entry.type,
        name: entry.name,
        kind,
        id,
        region: regionOf(all) ?? fallbackRegion,
        attributes: Object.fromEntries(
          allowed.filter((name) => all[name] !== undefined && !hidden.has(name)).map((name) => [name, all[name]]),
        ),
      };
      found.push(managed);
      if (kind === 'ec2' && !hidden.has(ROOT_BLOCK)) found.push(...rootVolume(managed, all));
    }
  }
  return found;
}

const rootBlocks = z.array(z.looseObject({ volume_id: z.string().min(1) })).length(1);

/** Nothing if the instance has no EBS root volume, or state does not say which one it is. */
function rootVolume(instance: ManagedResource, all: Record<string, unknown>): ManagedResource[] {
  const block = rootBlocks.safeParse(all[ROOT_BLOCK]).data?.[0];
  if (!block) return [];
  const volume = {
    ...instance,
    kind: 'ebs',
    address: `${instance.address}.${ROOT_BLOCK}[0]`,
    id: block.volume_id,
  } as const;
  const own = ['type', 'size', 'iops', 'throughput', 'encrypted'].map((name) => [
    name,
    block[sourceName(volume, name)],
  ]);
  const { tags, tags_all = tags, availability_zone } = instance.attributes;
  // The volume does not carry the tags of its instance, and opting out the instance has to cover its root volume.
  const inherited = { instance_tags: tags_all, availability_zone, outpost_arn: all['outpost_arn'] };
  const attributes = [...own, ...Object.entries(inherited)].filter(([, value]) => value !== undefined);
  return [{ ...volume, attributes: Object.fromEntries(attributes) }];
}

function check<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  // Paths and expected types only: zod messages never include the offending value.
  const issue = result.error.issues[0];
  throw new Error(`Malformed ${where}: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'invalid'}`);
}

function isSupported(type: string): type is ManagedResource['type'] {
  return Object.hasOwn(TYPES, type);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** `module.a["x.y"].module.b[0]` -> `['a', 'b']`. Keys may contain dots, brackets and escaped quotes. */
function moduleNames(address: string): string[] {
  const step = /module\.([^.[\]"]+)(?:\[(?:\d+|"(?:[^"\\]|\\.)*")\])?(?:\.(?=module\.)|$)/y;
  const names: string[] = [];
  while (step.lastIndex < address.length) {
    const name = step.exec(address)?.[1];
    if (name === undefined) throw new Error(`Malformed module address in Terraform state: ${address}`);
    names.push(name);
  }
  return names;
}

function indexSuffix(key: string | number | null | undefined): string {
  if (key === null || key === undefined) return '';
  if (typeof key === 'number') return `[${key}]`;
  return `[${JSON.stringify(key).replace(/([$%])\{/g, '$1$1{')}]`;
}

function regionOf(attributes: Record<string, unknown>): string | null {
  const region = text(attributes['region']) ?? text(text(attributes['arn'])?.split(':')[3]);
  if (region) return region;
  // Local and wavelength zones extend the region name: us-west-2-lax-1a is in us-west-2.
  return text(attributes['availability_zone'])?.match(/^[a-z]+(?:-[a-z]+)+?-\d+/)?.[0] ?? null;
}

/** Terraform records sensitive values as paths: `[[{ type: 'get_attr', value: 'password' }]]`. */
function sensitiveNames(paths: unknown[]): Set<string> {
  const step = z.looseObject({ value: z.string() });
  return new Set(
    paths.flatMap((path) => {
      const first = step.safeParse(Array.isArray(path) ? path[0] : path);
      return first.success ? [first.data.value] : [];
    }),
  );
}
