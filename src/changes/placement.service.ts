import { Inject, Injectable } from '@nestjs/common';
import { CLOUD, type Cloud } from '../core/ports.js';
import type { Change, Recommendation } from '../core/types.js';
import type { RunReads } from './run-reads.js';

export interface PlacedResource extends Pick<Recommendation, 'resource' | 'guards'> {
  placement: 'target' | 'pending' | 'elsewhere' | 'gone';
  detail: string;
}

/** Compares each live resource with what the change wanted. */
@Injectable()
export class PlacementService {
  constructor(@Inject(CLOUD) private readonly cloud: Cloud) {}

  locate(change: Change, reads: RunReads): Promise<PlacedResource[]> {
    return Promise.all(change.recommendations.map((item) => this.locateOne(item, change, reads)));
  }

  private async locateOne(
    { resource: recorded, changes, guards }: Recommendation,
    change: Change,
    reads: RunReads,
  ): Promise<PlacedResource> {
    let resource = recorded;
    let live = await this.cloud.liveAttributes(resource);
    if (live === null) {
      // Applying a change can replace the resource, which gives it a new id under the same address.
      const listed = (await reads.resources()).filter((item) => item.address === recorded.address);
      const replacement = listed.length === 1 ? listed[0] : undefined;
      if (replacement && replacement.id !== recorded.id) {
        resource = replacement;
        live = await this.cloud.liveAttributes(resource);
      }
      if (live === null) {
        // Between destroy and create, state still lists it. Wait for that rather than give up the watch.
        const placement = listed.length > 0 && change.state === 'merged' ? 'pending' : 'gone';
        return { resource, guards, placement, detail: `${recorded.address} no longer exists` };
      }
    }

    let placement: PlacedResource['placement'] = 'target';
    let detail = '';
    for (const { attribute, from, to } of changes) {
      const value = live[attribute];
      if (value !== undefined && String(value) === String(to)) continue;
      detail = `${resource.address} has ${attribute} ${value ?? 'unknown'}, expected ${to}`;
      // Without a known previous value we cannot tell "not applied yet" from "set by someone else".
      const untouched = value === undefined || from === null || String(value) === String(from);
      placement = untouched && (change.state === 'merged' || value === undefined) ? 'pending' : 'elsewhere';
      if (placement === 'elsewhere') break;
    }
    return { resource, guards, placement, detail };
  }
}

/** The first resource that someone changed or removed. A value the API did not report is no proof of that. */
export function findLost(places: readonly PlacedResource[]): PlacedResource | undefined {
  return places.find(({ placement }) => placement === 'elsewhere' || placement === 'gone');
}
