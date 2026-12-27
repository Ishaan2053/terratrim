import { attempt, Refused } from '../core/refused.js';
import type { Block } from '../hcl/ast.js';
import type { Configuration, Holder, Scope } from './configuration.js';
import { rejectOutsideUse } from './outside-callers.js';
import { rejectReaders } from './readers.js';
import { ROOT_BLOCK } from './root-volume.js';
import { at, attributesIn, type Named, plainName } from './syntax.js';

const EDITABLE = new Set(['aws_instance', 'aws_db_instance', 'aws_ebs_volume']);
const MODULE_META = new Set(['source', 'version', 'count', 'for_each', 'providers', 'depends_on']);

export interface Consumer {
  scope: Scope;
  type: string;
  name: string;
  nested: string | null;
  attribute: string;
}

/** Every resource block, in every scope, whose attribute takes its value from `holder`. */
export function consumersOf(config: Configuration, holder: Holder): Consumer[] {
  rejectOutsideUse(config, holder);
  const found: Consumer[] = [];
  const queue: { scope: Scope; kind: Named; name: string }[] = [];
  for (const scope of holder.kind === 'tfvars' ? [config.root] : config.scopesOf(holder.dir)) {
    if (holder.kind === 'attribute') found.push({ ...holder, scope });
    else if (holder.kind === 'argument') {
      queue.push({ scope: config.child(scope, holder.call), kind: 'var', name: holder.name });
    } else if (holder.kind !== 'default') {
      queue.push({ scope, kind: holder.kind === 'local' ? 'local' : 'var', name: holder.name });
    } else if (usesDefault(config, scope, holder.name)) {
      queue.push({ scope, kind: 'var', name: holder.name });
    }
  }

  const seen = new Set<string>();
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { scope, kind, name } = next;
    const key = JSON.stringify([scope.path, kind, name]);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const file of config.modules.dir(scope.dir).files) {
      for (const { attribute, blocks } of attributesIn(file.body)) {
        if (!attribute.value.references.some((r) => r.path[0] === kind && r.path[1] === name)) continue;
        const [block, inner] = blocks;
        const nested = inner?.type ?? null;
        const deep = blocks.length > 2 || (nested !== null && (nested !== ROOT_BLOCK || !isInstance(block)));
        const lost = () =>
          new Refused('shared-source', `${kind}.${name} is also used at ${at(file, attribute)}, which is not tracked`);
        if (!block || deep || !plainName(attribute.value)) throw lost();
        const [first = '', second = ''] = block.labels;
        if (block.type === 'locals') {
          queue.push({ scope, kind: 'local', name: attribute.name });
        } else if (block.type === 'module' && !MODULE_META.has(attribute.name) && scope.children.has(first)) {
          queue.push({ scope: config.child(scope, first), kind: 'var', name: attribute.name });
        } else if (block.type === 'resource' && EDITABLE.has(first)) {
          found.push({ scope, type: first, name: second, nested, attribute: attribute.name });
        } else {
          throw lost();
        }
      }
    }
  }
  for (const { nested, attribute, ...resource } of found) {
    rejectReaders(config, { ...resource, changed: nested ?? attribute });
  }
  return found;
}

/** Whether a scope uses the default of its variable, which it also does by passing null to one that is not nullable. */
function usesDefault(config: Configuration, scope: Scope, variable: string): boolean {
  const setting = config.setting(scope, 'var', variable);
  if (setting.holder.kind === 'default') return true;
  if (config.isNullable(scope, variable)) return false;
  const passed = attempt(() => config.follow(setting));
  if (!(passed instanceof Refused)) {
    if (passed.value.kind !== 'null') return false;
    if (!passed.nullMeansDefault) return true;
  }
  throw new Refused(
    'shared-source',
    `var.${variable} in ${scope.dir} gets its default if ${at(setting.file, setting.value)} is null, which cannot be told`,
  );
}

function isInstance(block: Block | undefined): boolean {
  return block?.type === 'resource' && block.labels[0] === 'aws_instance';
}
