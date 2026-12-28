import type { Plan, State } from './terraform.js';

/** The parts of `terraform providers schema -json` that we use. */
export type Schemas = Record<string, { resource_schemas: Record<string, { version: number; block: Block }> }>;

interface Block {
  attributes?: Record<string, { type?: Type; sensitive?: boolean }>;
  block_types?: Record<string, { nesting_mode: string; max_items?: number; block: Block }>;
}
type Type = string | [string, ...unknown[]];
type Values = Record<string, unknown>;

/**
 * The state as if `plan` had been applied. What AWS would have chosen is made up: text looks like an ARN and says where it
 * belongs, so that every reader gets a value of its own.
 */
export function stateAfter(plan: Plan, schemas: Schemas): State {
  const resources = plan.resources.flatMap((r) => {
    if (r.mode !== 'managed' || r.change.after === null) return [];
    const { version, block } = schemas[r.provider_name]!.resource_schemas[r.type]!;
    const attributes = fill(block, r.change.after, r.change.after_unknown, r.address);
    for (const [name, { type }] of Object.entries(block.attributes ?? {})) {
      const value = attributes[name] ?? null;
      if (type === 'dynamic' && value !== null) attributes[name] = { value, type: typeOf(value) };
    }
    const sensitive = Object.entries(block.attributes ?? {}).filter(([, attribute]) => attribute.sensitive);
    const instance = {
      index_key: r.index,
      schema_version: version,
      attributes,
      // Terraform plans an update if these are not marked.
      sensitive_attributes: sensitive.map(([value]) => [{ type: 'get_attr', value }]),
    };
    const provider = `provider["${r.provider_name}"]`;
    return [{ module: r.module_address, mode: r.mode, type: r.type, name: r.name, provider, instances: [instance] }];
  });
  return { resources, outputs: plan.outputValues };
}

function fill(block: Block, known: Values, unknown: Values, path: string): Values {
  const filled = { ...known };
  for (const [name, mark] of Object.entries(unknown)) {
    const nested = block.block_types?.[name];
    const place = `${path}/${name}`;
    if (mark === true) {
      filled[name] = nested ? madeUpBlocks(nested, place) : madeUp(block.attributes?.[name]?.type, place);
    } else if (nested && Array.isArray(mark)) {
      const blocks = known[name] as Values[];
      filled[name] = mark.map((inner, i) => fill(nested.block, blocks[i]!, inner, place));
    }
  }
  return filled;
}

function madeUp(type: Type | undefined, place: string): unknown {
  switch (typeof type === 'string' ? type : type?.[0]) {
    case 'number':
      return 1;
    case 'bool':
      return false;
    case 'list':
    case 'set':
      return [];
    case 'map':
      return {};
    default:
      return `arn:aws:x:us-east-1:123456789012:${place}`;
  }
}

/** Blocks that can be there only once, such as the root volume, are what AWS reports for every resource. */
function madeUpBlocks(
  { nesting_mode, max_items, block }: { nesting_mode: string; max_items?: number; block: Block },
  place: string,
): Values[] {
  if (nesting_mode !== 'list' || max_items !== 1) return [];
  const names = [...Object.keys(block.attributes ?? {}), ...Object.keys(block.block_types ?? {})];
  return [fill(block, {}, Object.fromEntries(names.map((name) => [name, true])), place)];
}

/** Terraform stores the type next to a value that can have any. */
function typeOf(value: unknown): unknown {
  if (value === null) return 'dynamic';
  if (Array.isArray(value)) return ['tuple', value.map(typeOf)];
  if (typeof value !== 'object') return typeof value === 'boolean' ? 'bool' : typeof value;
  return ['object', Object.fromEntries(Object.entries(value).map(([name, part]) => [name, typeOf(part)]))];
}
