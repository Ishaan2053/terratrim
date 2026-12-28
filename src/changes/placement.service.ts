import { Inject, Injectable } from '@nestjs/common';
import { mapLimit, PARALLEL_READS } from '../core/concurrency.js';
import { CHANGE_STORE, type ChangeStore, CLOCK, CLOUD, type Clock, type Cloud } from '../core/ports.js';
import { HOUR_MS } from '../core/time.js';
import type { AttributeChange, Change, Deployment, ManagedResource, Recommendation } from '../core/types.js';
import { keyOf } from '../terraform/addresses.js';
import { WORKFLOW_OPTIONS, type WorkflowOptions } from './changes.module-definition.js';
import type { PlacedResource } from './places.js';
import type { RunReads } from './run-reads.js';

/** While Terraform replaces a resource, both AWS and the state can be without it, also when the apply needs a retry. */
const REPLACEMENT_GRACE_MS = 6 * HOUR_MS;

type Live = Record<string, string | number>;

/** Compares each live resource with what the change wanted, and remembers since when it has been that way. */
@Injectable()
export class PlacementService {
  constructor(
    @Inject(CLOUD) private readonly cloud: Cloud,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(WORKFLOW_OPTIONS) private readonly options: WorkflowOptions,
  ) {}

  async locate(change: Change, reads: RunReads): Promise<PlacedResource[]> {
    const known = new Map(this.store.deployments(change.id).map((item) => [item.key, item]));
    const places = await mapLimit(change.recommendations, PARALLEL_READS, (item) => {
      // Another workspace can have the same address, so what belongs to the rest of the change is not a replacement.
      const others = change.recommendations.filter((other) => other !== item).map(({ resource }) => resource);
      const taken = others.flatMap((other) => [
        keyOf(other),
        keyOf({ ...other, id: known.get(keyOf(other))?.resourceId ?? other.id }),
      ]);
      return this.locateOne(item, known.get(keyOf(item.resource)), new Set(taken), reads);
    });
    const news = places
      .map(({ deployment }) => deployment)
      .filter((item) => !sameDeployment(item, known.get(item.key)));
    if (news.length > 0) this.store.saveDeployments(change.id, change.state, news);
    return places;
  }

  private async locateOne(
    { resource: recorded, changes, guards }: Recommendation,
    known: Deployment | undefined,
    taken: ReadonlySet<string>,
    reads: RunReads,
  ): Promise<PlacedResource> {
    const { address } = recorded;
    const before: Deployment = known ?? {
      key: keyOf(recorded),
      resourceId: null,
      deployedAt: null,
      runningSince: null,
      missingSince: null,
      rolledBack: false,
    };
    const { resource, live, listed } = await this.find(recorded, taken, reads);
    const now = this.clock.now();
    if (live === null) {
      const missingSince = before.missingSince ?? now;
      const deployment = { ...before, missingSince };
      const pending = before.deployedAt === null ? 'pending' : 'missing';
      const placement = this.isGone(deployment, missingSince, listed, now) ? 'gone' : pending;
      return { resource, guards, deployment, placement, detail: `${address} no longer exists` };
    }

    const { placement, detail } = compare(live, changes, before.deployedAt !== null);
    const unbroken = before.resourceId === resource.id && before.missingSince === null;
    const deployment: Deployment =
      placement === 'target'
        ? {
            key: before.key,
            resourceId: resource.id,
            deployedAt: before.deployedAt ?? now,
            // A new instance has to boot and warm up again, so nothing from before it counts.
            runningSince: (unbroken ? before.runningSince : null) ?? now,
            missingSince: null,
            rolledBack: false,
          }
        : {
            ...before,
            runningSince: null,
            missingSince: null,
            rolledBack: before.rolledBack || placement === 'rolled-back',
          };
    return { resource, guards, deployment, placement, detail: `${address} ${detail}` };
  }

  /** Applying a change can replace the resource, which gives it a new id under the same address. */
  private async find(recorded: ManagedResource, taken: ReadonlySet<string>, reads: RunReads) {
    const live = await this.cloud.liveAttributes(recorded);
    if (live !== null) return { resource: recorded, live, listed: true };
    const listed = (await reads.resources()).filter(
      (resource) =>
        resource.address === recorded.address && resource.region === recorded.region && !taken.has(keyOf(resource)),
    );
    const [replacement] = listed;
    if (!replacement || listed.length > 1 || replacement.id === recorded.id) {
      return { resource: recorded, live, listed: listed.length > 0 };
    }
    return { resource: replacement, live: await this.cloud.liveAttributes(replacement), listed: true };
  }

  /** State that still lists the resource says that it is coming back, but not for ever. */
  private isGone({ deployedAt }: Deployment, missingSince: number, listed: boolean, now: number): boolean {
    if (now - missingSince < REPLACEMENT_GRACE_MS) return false;
    return !listed || (deployedAt !== null && now - deployedAt >= this.options.watchDeadlineMs);
  }
}

function compare(
  live: Live,
  changes: readonly AttributeChange[],
  deployed: boolean,
): Pick<PlacedResource, 'placement' | 'detail'> {
  const is = (attribute: string, value: string | number) => String(live[attribute]) === String(value);
  const describe = ({ attribute, to }: AttributeChange) =>
    `has ${attribute} ${live[attribute] ?? 'unknown'}, expected ${to}`;
  // A value the API did not report is no proof that somebody changed a resource that had it.
  const off = changes.filter(({ attribute, to }) => !is(attribute, to) && !(deployed && live[attribute] === undefined));
  const [first] = off;
  if (!first) return { placement: 'target', detail: '' };

  if (deployed) {
    const known = changes.filter(({ from }) => from !== null);
    const undone = known.length > 0 && known.every(({ attribute, from }) => from !== null && is(attribute, from));
    return { placement: undone ? 'rolled-back' : 'elsewhere', detail: describe(first) };
  }
  // Without a known previous value we cannot tell "not applied yet" from "set by someone else".
  const foreign = off.find(
    ({ attribute, from }) => from !== null && live[attribute] !== undefined && !is(attribute, from),
  );
  return { placement: foreign ? 'elsewhere' : 'pending', detail: describe(foreign ?? first) };
}

function sameDeployment(a: Deployment, b: Deployment | undefined): boolean {
  return (
    a.resourceId === b?.resourceId &&
    a.deployedAt === b.deployedAt &&
    a.runningSince === b.runningSince &&
    a.missingSince === b.missingSince &&
    a.rolledBack === b.rolledBack
  );
}
