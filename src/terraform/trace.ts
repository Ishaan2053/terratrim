import { attempt, Refused } from '../core/refused.js';
import type { ManagedResource, PlannedEdit, Recommendation, Refusal, SourceEdit, TraceHop } from '../core/types.js';
import { joinTrails } from '../core/values.js';
import { compare, keyOf, list } from './addresses.js';
import { caveatsFor } from './caveats.js';
import { Configuration, findPlace } from './configuration.js';
import { type Draft, Drafter, type Insertion, rejectIgnored } from './draft.js';
import { resolve } from './follow.js';
import { checkRootModule } from './root-module.js';
import { sourceName } from './root-volume.js';
import { at, attributeOf } from './syntax.js';
import type { Source } from './var-files.js';
import { verify } from './verify.js';

export interface PlanInput extends Source {
  resources: ManagedResource[];
  recommendations: Recommendation[];
}

export interface PlanOutput {
  plans: { recommendations: Recommendation[]; plan: PlannedEdit }[];
  refusals: Refusal[];
}

/**
 * Finds the edits that make the recommendations true. What cannot be edited safely is refused, with a reason. Throws
 * `RootModuleError` if the root module or a configured var file is missing, which would only look like many refusals.
 */
export function planEdits(input: PlanInput): PlanOutput {
  const steps = planInSteps(input);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** `planEdits` with a stop after every recommendation and every plan, because thousands of them take seconds. */
export function* planInSteps(input: PlanInput): Generator<void, PlanOutput> {
  checkRootModule(input);
  const config = new Configuration(input);
  const drafter = new Drafter(config, input.resources, input.recommendations);
  const refusals: Refusal[] = [];
  const refuse = (recommendation: Recommendation, reason: Refused) =>
    refusals.push({ address: recommendation.resource.address, code: reason.code, detail: reason.message });

  let drafts: Draft[] = [];
  for (const recommendation of input.recommendations) {
    const draft = attempt(() => drafter.draft(recommendation));
    if (draft instanceof Refused) refuse(recommendation, draft);
    else drafts.push(draft);
    yield;
  }

  // A shared value can only change if every resource behind it can, so one refusal may cause others.
  for (;;) {
    const possible = new Set(drafts.map((draft) => keyOf(draft.recommendation.resource)));
    const blocked = drafts.filter((draft) => draft.affected.some((r) => !possible.has(keyOf(r))));
    if (blocked.length === 0) break;
    for (const draft of blocked) {
      const others = draft.affected.filter((r) => !possible.has(keyOf(r))).map((r) => r.address);
      refuse(
        draft.recommendation,
        new Refused('shared-source', `Shares its value with ${list(others)}, which cannot be changed`),
      );
    }
    drafts = drafts.filter((draft) => !blocked.includes(draft));
  }

  const plans: PlanOutput['plans'] = [];
  for (const group of groupDrafts(drafts)) {
    const plan = attempt(() => combine(config, input, group));
    if (plan instanceof Refused) for (const draft of group) refuse(draft.recommendation, plan);
    else plans.push({ recommendations: withCaveats(config, group), plan });
    yield;
  }
  return { plans, refusals };
}

export type ResolvedValue =
  { kind: 'value'; value: string | number } | { kind: 'absent' } | { kind: 'unknown'; refusal: Refusal };

/** What the source says one attribute of a resource should be. The simulated `terraform apply` relies on this. */
export function resolveAttribute(source: Source, resource: ManagedResource, name: string): ResolvedValue {
  const literal = attempt(() => {
    const config = new Configuration(source);
    const place = findPlace(config, resource);
    rejectIgnored(place, [name]);
    const attribute = attributeOf(place.node, sourceName(resource, name));
    return attribute ? resolve(config, place, attribute) : null;
  });
  if (literal instanceof Refused) {
    return {
      kind: 'unknown',
      refusal: { address: resource.address, code: literal.code, detail: literal.message },
    };
  }
  if (literal === null || literal.value.kind === 'null') return { kind: 'absent' };
  return { kind: 'value', value: literal.value.value };
}

function withCaveats(config: Configuration, group: Draft[]): Recommendation[] {
  const caveats = caveatsFor(
    config,
    group.flatMap((draft) => draft.holders),
  );
  return group.map(({ recommendation }) => ({
    ...recommendation,
    caveats: [...recommendation.caveats, ...caveats],
  }));
}

/** Drafts that share an edit or a resource belong in one pull request. */
function groupDrafts(drafts: Draft[]): Draft[][] {
  const groups = new Set<{ ids: string[]; members: number[] }>();
  const groupOf = new Map<string, { ids: string[]; members: number[] }>();
  for (const [index, draft] of drafts.entries()) {
    const own = [...[draft.recommendation.resource, ...draft.affected].map(keyOf), ...draft.edits.map(placeOf)];
    const joined = new Set(own.flatMap((id) => groupOf.get(id) ?? []));
    const merged = {
      ids: [...new Set([...own, ...[...joined].flatMap(({ ids }) => ids)])],
      members: [...[...joined].flatMap(({ members }) => members), index],
    };
    for (const group of joined) groups.delete(group);
    groups.add(merged);
    for (const id of merged.ids) groupOf.set(id, merged);
  }
  return [...groups].map(({ members }) => members.sort((a, b) => a - b).map((index) => drafts[index]!));
}

function combine(config: Configuration, input: PlanInput, group: Draft[]): PlannedEdit {
  const edits = new Map<string, SourceEdit>();
  const insertions = new Map<string, Insertion>();
  const trails = new Map<string, TraceHop[]>();
  for (const draft of group) {
    for (const edit of draft.edits) {
      const other = edits.get(placeOf(edit));
      if (other && other.replacement !== edit.replacement) {
        const file = config.modules.parse(edit.file);
        throw new Refused('shared-source', `Resources need different values at ${at(file, { range: edit })}`);
      }
      edits.set(placeOf(edit), edit);
    }
    for (const insertion of draft.insertions) insertions.set(`${insertion.file}:${insertion.after}`, insertion);
    for (const trail of draft.trails) trails.set(JSON.stringify(trail), trail);
  }
  const plan: PlannedEdit = {
    edits: [...edits.values()].sort((a, b) => compare(a.file, b.file) || a.start - b.start),
    trail: joinTrails([...trails.values()]),
    affected: [...new Set(group.flatMap((draft) => draft.affected.map((r) => r.address)))].sort(compare),
  };
  verify(config, input, group, plan.edits, [...insertions.values()]);
  return plan;
}

function placeOf(edit: SourceEdit): string {
  return `${edit.file}:${edit.start}:${edit.end}`;
}
