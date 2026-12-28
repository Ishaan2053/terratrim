import { Refused } from '../core/refused.js';
import type { Attribute, Block, HclFile, Reference } from '../hcl/ast.js';
import type { Configuration, Scope } from './configuration.js';
import { selectionFrom } from './selection.js';
import { at, attributeOf, attributesIn, type Located } from './syntax.js';

/** Blocks that name a resource without reading it. */
const ADDRESS_ONLY = new Set(['moved', 'import', 'removed']);

/**
 * Attributes that change with another one. The provider plans new addresses for an instance that has a public one, because a
 * resize stops it. The CPU options follow the type once it is applied, which shows in the next plan.
 */
const CHANGE_WITH: Record<string, readonly string[]> = {
  instance_type: ['public_ip', 'public_dns', 'cpu_options', 'cpu_core_count', 'cpu_threads_per_core'],
};
const NOT_ON_UPDATE = new Set(['before_create', 'after_create', 'before_destroy', 'after_destroy']);

interface ResourceAttribute {
  scope: Scope;
  type: string;
  name: string;
  /** The nested block for a root volume, because a reference reads it as a whole. */
  changed: string;
}

/** `other = aws_instance.web.instance_type`, `replace_triggered_by`, data sources and actions would react to the edit too. */
export function rejectReaders(config: Configuration, { scope, type, name, changed }: ResourceAttribute): void {
  const { files, resources } = config.modules.dir(scope.dir);
  const resource = resources.get(`${type}.${name}`);
  const block = resource?.node;
  if (resource) rejectActions(resource);
  const waiting = config.dataSources.waitingFor(scope, `${type}.${name}`);
  if (waiting !== null) {
    throw new Refused(
      'shared-source',
      `Data at ${waiting} depends on ${type}.${name}, and Terraform would not know it before the apply`,
    );
  }
  const changing = [changed, ...(CHANGE_WITH[changed] ?? [])];
  const repeated = block !== undefined && ['count', 'for_each'].some((meta) => attributeOf(block, meta));
  for (const file of files) {
    for (const { attribute, blocks } of attributesIn(file.body)) {
      if (attribute.name === 'depends_on' || ADDRESS_ONLY.has(blocks[0]?.type ?? '')) continue;
      const own = isPostcondition(blocks, type, name);
      for (const reference of attribute.value.references) {
        // `resource.aws_instance.web` is the same as `aws_instance.web`.
        const start = reference.path[0] === 'resource' ? 1 : 0;
        const [first, second] = reference.path.slice(start);
        const read =
          first === type && second === name
            ? readBy(file, attribute, reference, { depth: start + 2, repeated, changing })
            : own && reference.path[0] === 'self'
              ? readBy(file, attribute, reference, { depth: 1, repeated: false, changing })
              : null;
        if (read === null) continue;
        const place = at(file, attribute);
        throw new Refused(
          'shared-source',
          read === WHOLE
            ? `${type}.${name} is used as a whole at ${place}, so its ${changed} may be read there`
            : read === changed
              ? `${type}.${name}.${changed} is also read at ${place}, which is not tracked`
              : `${type}.${name}.${read} is read at ${place}, and it changes with ${changed}`,
        );
      }
    }
  }
}

/** Terraform would run these when it applies the edit. */
function rejectActions({ file, node: { body } }: Located<Block>): void {
  const lifecycles = body.blocks.filter(({ type }) => type === 'lifecycle');
  for (const trigger of lifecycles.flatMap((block) =>
    block.body.blocks.filter(({ type }) => type === 'action_trigger'),
  )) {
    const events = attributeOf(trigger, 'events')?.value;
    const items = events?.kind === 'tuple' ? events.items : [];
    const harmless = items.every(
      (item) => item.kind === 'reference' && NOT_ON_UPDATE.has(item.reference.path.join('.')),
    );
    if (items.length > 0 && harmless) continue;
    throw new Refused('shared-source', `An update would run the actions at ${at(file, trigger)}`);
  }
}

/** The one place where `self` matters here. Provisioners and connections only run at creation, actions are checked apart. */
function isPostcondition([resource, lifecycle, condition]: Block[], type: string, name: string): boolean {
  return (
    resource?.type === 'resource' &&
    resource.labels[0] === type &&
    resource.labels[1] === name &&
    lifecycle?.type === 'lifecycle' &&
    condition?.type === 'postcondition'
  );
}

interface Read {
  /** How many names the object itself takes: one for `self`, two for `aws_instance.web`, three with `resource.`. */
  depth: number;
  /** Whether the resource has several instances, so that its bare name stands for all of them. */
  repeated: boolean;
  /** The changed attribute, and those that change with it. */
  changing: readonly string[];
}

const WHOLE = '*';

/** The changing attribute that a reference reads, or `WHOLE` for the whole object and so perhaps that attribute too. */
function readBy(
  file: HclFile,
  { value }: Attribute,
  reference: Reference,
  { depth, repeated, changing }: Read,
): string | null {
  const ifChanging = (name: string) => (changing.includes(name) ? name : null);
  const steps = reference.steps.slice(depth);
  // Only a resource has its instances in between. `x["size"]` of a loop variable is an attribute.
  const index = depth > 1 && typeof steps[0] !== 'string' ? steps.shift() : undefined;
  const [read] = steps;
  if (typeof read === 'string') return ifChanging(read);
  if (read !== undefined) return WHOLE;

  const { start, end } = value.range;
  const indexed = Boolean(index) || reference.path[0] === 'self';
  const selection = selectionFrom(
    file.text.slice(start, end),
    reference.range.start - start,
    reference.range.end - start,
    { instance: indexed || !(repeated || index === null), collection: !indexed },
  );
  if (selection === null) return WHOLE;
  if (selection.kind === 'nothing') return null;
  if (selection.kind === 'attribute') return ifChanging(selection.name);
  const uses = value.references.filter(({ path }) => path[0] === selection.name);
  return uses.every(({ steps: [, name] }) => typeof name === 'string' && !changing.includes(name)) ? null : WHOLE;
}
