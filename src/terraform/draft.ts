import { attempt, Refused } from '../core/refused.js';
import type { AttributeChange, ManagedResource, Recommendation, SourceEdit, TraceHop } from '../core/types.js';
import type { Attribute, HclFile } from '../hcl/ast.js';
import { blockName, type InstanceKeys, instanceKeys, keyOf, list, overlap } from './addresses.js';
import { Configuration, findPlace, type Holder, type Place } from './configuration.js';
import { consumersOf } from './consumers.js';
import { type Literal, resolve } from './follow.js';
import { render, sameValue } from './literals.js';
import { nestedBlock, sourceName } from './root-volume.js';
import { at, attributeOf } from './syntax.js';
import { varFileHint, varFilesSetting } from './var-files.js';

export interface Insertion {
  file: string;
  /** Start of the attribute the new lines follow. */
  after: number;
  attributes: { name: string; value: string }[];
}

export interface Draft {
  recommendation: Recommendation;
  edits: SourceEdit[];
  insertions: Insertion[];
  /** One for each attribute that is followed. */
  trails: TraceHop[][];
  /** The places in source that are edited. */
  holders: Holder[];
  /** Everything that changes with these edits, including the resource itself. */
  affected: ManagedResource[];
}

/** Instances that get `attribute` from an edited place. */
interface Fed {
  attribute: string;
  instances: ManagedResource[];
}

export class Drafter {
  /** By block name without the nested part. Only the exact block matters, and there can be thousands of others. */
  private readonly described: ReadonlyMap<string, { instance: ManagedResource; keys: InstanceKeys }[]>;
  private readonly recommendations: Map<string, Recommendation>;
  private readonly fed = new Map<string, Fed[] | Refused>();
  private readonly withVarFile = new Map<string, Configuration>();

  constructor(
    private readonly config: Configuration,
    resources: ManagedResource[],
    recommendations: Recommendation[],
  ) {
    const known = new Map([...resources, ...recommendations.map((x) => x.resource)].map((r) => [keyOf(r), r]));
    const instances = [...known.values()].map((instance) => ({ instance, keys: instanceKeys(instance) }));
    this.described = Map.groupBy(instances, ({ instance: r }) => blockName(r.modulePath, r.type, r.name, null));
    this.recommendations = new Map(recommendations.map((r) => [keyOf(r.resource), r]));
  }

  draft(recommendation: Recommendation): Draft {
    const { resource, changes } = recommendation;
    const place = findPlace(this.config, resource);
    const { scope, file, node: block, nested } = place;
    rejectIgnored(
      place,
      changes.map((change) => change.attribute),
    );
    if (changes.some(({ attribute }) => attribute === 'instance_type')) rejectCpuOptions(place);

    const draft: Draft = { recommendation, edits: [], insertions: [], trails: [], holders: [], affected: [] };
    const missing: AttributeChange[] = [];
    let anchor: Attribute | null = null;
    for (const change of changes) {
      const name = sourceName(resource, change.attribute);
      const attribute = attributeOf(block, name);
      if (!attribute) {
        if (change.from === null) missing.push(change);
        else {
          throw new Refused(
            'untraceable-expression',
            `${name} is not set in the ${nested ?? 'resource'} block at ${at(file, block)}`,
          );
        }
        continue;
      }
      const literal = resolve(this.config, place, attribute);
      draft.trails.push(literal.hops);
      if (change.from !== null && !anchor && literal.hops.length === 1) anchor = attribute;
      if (!this.needsEdit(resource, change, literal)) continue;
      const { start, end } = literal.value.range;
      draft.edits.push({ file: literal.file.path, start, end, replacement: render(change.to, literal.value.kind) });
      this.follow(draft, literal.holder, change);
      this.rejectOverridden(resource, name, literal);
    }

    if (missing.length > 0) {
      const added = missing.map((change) => ({ change, name: sourceName(resource, change.attribute) }));
      const names = added.map(({ name }) => name).join(' and ');
      if (!anchor) {
        throw new Refused(
          'untraceable-expression',
          `${names} must be set too, but ${at(file, block)} does not have them and takes the rest from elsewhere. Set them there from the same place, for example ${added[0]!.name} = each.value.${added[0]!.name}, with null in the map`,
        );
      }
      const attributes = added.map(({ change, name }) => ({ name, value: render(change.to, 'null') }));
      this.insert(draft, file, anchor, attributes);
      for (const { change, name: attribute } of added) {
        const { type, name } = resource;
        this.follow(
          draft,
          { kind: 'attribute', file: file.path, dir: scope.dir, type, name, nested, attribute, path: [] },
          change,
        );
      }
    }
    if (draft.edits.length === 0)
      throw new Refused('drift', `The source at ${at(file, block)} already has this change`);
    return draft;
  }

  private insert(draft: Draft, file: HclFile, anchor: Attribute, attributes: Insertion['attributes']): void {
    const { text } = file;
    const lineStart = text.lastIndexOf('\n', anchor.nameRange.start - 1) + 1;
    const indent = text.slice(lineStart, anchor.nameRange.start);
    if (indent.trim() !== '') {
      throw new Refused('untraceable-expression', `No line of its own for ${anchor.name} at ${at(file, anchor)}`);
    }
    const newline = text.indexOf('\n', anchor.range.end);
    const crlf = newline > 0 && text[newline - 1] === '\r';
    const end = newline < 0 ? text.length : crlf ? newline - 1 : newline;
    // Line up with the anchor's equals sign, as terraform fmt would when the name is short enough.
    const column = (/^[ \t]*(?==)/.exec(text.slice(anchor.nameRange.end))?.[0].length ?? 1) - 1;
    const width = anchor.name.length + Math.max(column, 0);
    const lines = attributes.map(
      ({ name, value }) => `${crlf ? '\r\n' : '\n'}${indent}${name.padEnd(width)} = ${value}`,
    );
    draft.edits.push({ file: file.path, start: end, end, replacement: lines.join('') });
    draft.insertions.push({ file: file.path, after: anchor.nameRange.start, attributes });
  }

  /** Many resources can get their size from one place, and all of them ask. */
  private fedBy(holder: Holder): Fed[] {
    const key = JSON.stringify(holder);
    const fed = this.fed.get(key) ?? attempt(() => this.findFed(holder));
    this.fed.set(key, fed);
    if (fed instanceof Refused) throw fed;
    return fed;
  }

  private findFed(holder: Holder): Fed[] {
    return consumersOf(this.config, holder).map(({ scope, keys, type, name, nested, attribute }) => {
      const described = (this.described.get(blockName(scope.path, type, name, null)) ?? [])
        .filter((known) => overlap(keys, known.keys))
        .map(({ instance }) => instance);
      const instances = described.filter((r) => nestedBlock(r) === nested);
      // State can list an instance without saying which volume is its root. The edit would change that one unseen.
      if (instances.length === 0 || instances.length < described.length - instances.length) {
        throw new Refused(
          'shared-source',
          `${blockName(scope.path, type, name, nested, keys)} would use the same value, but is not in state`,
        );
      }
      return { attribute, instances };
    });
  }

  /** Requires everything fed by `holder` to want the same change, and records it as affected. */
  private follow(draft: Draft, holder: Holder, change: AttributeChange): void {
    draft.holders.push(holder);
    const disagree: string[] = [];
    const affected: ManagedResource[] = [];
    for (const { attribute, instances } of this.fedBy(holder)) {
      for (const instance of instances) {
        const wanted = this.recommendations
          .get(keyOf(instance))
          ?.changes.find((candidate) => sourceName(instance, candidate.attribute) === attribute);
        if (wanted && sameValue(wanted.to, change.to)) affected.push(instance);
        else disagree.push(instance.address);
      }
    }
    if (disagree.length > 0) {
      throw new Refused(
        'shared-source',
        `${change.attribute} comes from a value shared with ${list(disagree)}, which should not change to ${change.to}`,
      );
    }
    const { resource } = draft.recommendation;
    if (!affected.some((instance) => keyOf(instance) === keyOf(resource))) {
      throw new Refused('drift', `${resource.address} is in state, but the source no longer has that instance`);
    }
    draft.affected.push(...affected);
  }

  /**
   * Someone who forgets a var file gets an edit without any effect, if the file sets the same value as the default. With
   * another value the state would not match, so the file must belong to another environment.
   */
  private rejectOverridden(resource: ManagedResource, attribute: string, { holder, value }: Literal): void {
    const { modules, source } = this.config;
    if (source.varFiles.length > 0 || !this.config.isShared(holder)) return;
    const same = varFilesSetting(modules, source, holder.name).filter((path) => {
      const other = this.withVarFile.get(path) ?? new Configuration({ ...source, varFiles: [path] }, modules);
      this.withVarFile.set(path, other);
      const set = attempt(() => {
        const place = findPlace(other, resource);
        return resolve(other, place, attributeOf(place.node, attribute)!).value;
      });
      return (
        set instanceof Refused || (set.kind !== 'null' && value.kind !== 'null' && sameValue(set.value, value.value))
      );
    });
    if (same.length > 0) {
      throw new Refused(
        'untraceable-expression',
        `The edit of var.${holder.name} in ${holder.file} may have no effect. ${varFileHint(same)}`,
      );
    }
  }

  private needsEdit(resource: ManagedResource, change: AttributeChange, literal: Literal): boolean {
    const source = literal.value.kind === 'null' ? null : literal.value.value;
    const state = resource.attributes[change.attribute];
    const matchesState = state === undefined || state === null || sameValue(source, state);
    if (change.from === null) {
      if (source === null) return true;
      if (sameValue(source, change.to)) return false;
      if (state !== undefined && state !== null && matchesState) return true;
    } else if (sameValue(source, change.from) && matchesState) {
      return true;
    }
    const { holder } = literal;
    const hint = this.config.isShared(holder)
      ? varFileHint(varFilesSetting(this.config.modules, this.config.source, holder.name))
      : '';
    throw new Refused(
      'drift',
      `${change.attribute} is ${source} at ${at(literal.file, literal.value)} but ${state ?? change.from ?? 'unset'} in state${hint && `. var.${holder.name}: ${hint}`}`,
    );
  }
}

/**
 * They are valid for certain types only. If the new type does not have them, the provider may stop the instance to set
 * them, fail, and not start it again.
 * https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instance-cpu-options-rules.html
 */
function rejectCpuOptions({ file, resource: { body } }: Place): void {
  const options =
    body.blocks.find(({ type, labels }) => type === 'cpu_options' || labels[0] === 'cpu_options') ??
    body.attributes.find(({ name }) => name === 'cpu_core_count' || name === 'cpu_threads_per_core');
  if (!options) return;
  throw new Refused(
    'untraceable-expression',
    `The CPU options at ${at(file, options)} belong to the current instance type. Change both by hand`,
  );
}

export function rejectIgnored({ file, resource, nested }: Place, attributes: string[]): void {
  const changed = nested === null ? attributes : [nested];
  for (const lifecycle of resource.body.blocks.filter((b) => b.type === 'lifecycle')) {
    const ignored = attributeOf(lifecycle, 'ignore_changes');
    if (!ignored) continue;
    const items = ignored.value.kind === 'tuple' ? ignored.value.items : [ignored.value];
    const names = items.map(({ range }) => /^"?([\w-]+|\*)/.exec(file.text.slice(range.start, range.end))?.[1] ?? '*');
    const hit = names.find((name) => name === 'all' || name === '*' || changed.includes(name));
    if (hit !== undefined) {
      throw new Refused('ignored-by-lifecycle', `Terraform ignores changes to ${hit} at ${at(file, ignored)}`);
    }
  }
}
