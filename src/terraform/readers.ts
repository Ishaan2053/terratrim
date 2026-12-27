import { Refused } from '../core/refused.js';
import type { Attribute, Block, HclFile, Reference } from '../hcl/ast.js';
import type { Configuration, Scope } from './configuration.js';
import { selectionFrom } from './selection.js';
import { at, attributeOf, attributesIn } from './syntax.js';

/** Blocks that name a resource without reading it. */
const ADDRESS_ONLY = new Set(['moved', 'import', 'removed']);

interface ResourceAttribute {
  scope: Scope;
  type: string;
  name: string;
  /** The nested block for a root volume, because a reference reads it as a whole. */
  changed: string;
}

/** `other = aws_instance.web.instance_type` or `replace_triggered_by` would react to the edit too. */
export function rejectReaders(config: Configuration, { scope, type, name, changed }: ResourceAttribute): void {
  const { files, resources } = config.modules.dir(scope.dir);
  const block = resources.get(`${type}.${name}`)?.node;
  const repeated = block !== undefined && ['count', 'for_each'].some((meta) => attributeOf(block, meta));
  for (const file of files) {
    for (const { attribute, blocks } of attributesIn(file.body)) {
      if (attribute.name === 'depends_on' || ADDRESS_ONLY.has(blocks[0]?.type ?? '')) continue;
      const own = isPostcondition(blocks, type, name);
      for (const reference of attribute.value.references) {
        const [first, second] = reference.path;
        const read =
          first === type && second === name
            ? readBy(file, attribute, reference, { depth: 2, repeated, changed })
            : own && first === 'self'
              ? readBy(file, attribute, reference, { depth: 1, repeated: false, changed })
              : null;
        if (read === null) continue;
        const place = at(file, attribute);
        throw new Refused(
          'shared-source',
          read === 'attribute'
            ? `${type}.${name}.${changed} is also read at ${place}, which is not tracked`
            : `${type}.${name} is used as a whole at ${place}, so its ${changed} may be read there`,
        );
      }
    }
  }
}

/** The one place where `self` can make a plan or apply fail. Provisioners and connections only run at creation. */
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
  /** How many names the object itself takes: two for `aws_instance.web`, one for `self`. */
  depth: number;
  /** Whether the resource has several instances, so that its bare name stands for all of them. */
  repeated: boolean;
  changed: string;
}

/** Whether a reference reads the changed attribute, or the whole object and so perhaps that attribute too. */
function readBy(
  file: HclFile,
  { value }: Attribute,
  reference: Reference,
  { depth, repeated, changed }: Read,
): 'attribute' | 'whole' | null {
  const text = textOf(file, reference);
  const read = attributeRead(text, depth);
  if (read !== null) return read === changed ? 'attribute' : null;

  const { start, end } = value.range;
  const indexed = /\[(?!\s*\*)|\.\d/.test(text) || text.startsWith('self');
  const splat = !indexed && text.includes('*');
  const selection = selectionFrom(
    file.text.slice(start, end),
    reference.range.start - start,
    reference.range.end - start,
    { instance: indexed || !(repeated || splat), collection: !indexed },
  );
  if (selection === null) return 'whole';
  if (selection.kind === 'nothing') return null;
  if (selection.kind === 'attribute') return selection.name === changed ? 'attribute' : null;
  const uses = value.references.filter(({ path }) => path[0] === selection.name);
  return uses.every((use) => ![null, changed].includes(attributeRead(textOf(file, use), 1))) ? null : 'whole';
}

/** The attribute a reference reads: `aws_instance.web[0].id` -> `id`. Null for the whole object. */
function attributeRead(reference: string, depth: number): string | null {
  let flat = reference.replace(/\s+/g, '');
  for (let before = ''; before !== flat; ) {
    before = flat;
    flat = flat.replace(/\[[^[\]]*\]/g, '');
  }
  return flat.split('.').filter((part) => !/^(\*|\d+)$/.test(part))[depth] ?? null;
}

function textOf(file: HclFile, { range }: Reference): string {
  return file.text.slice(range.start, range.end);
}
