import { DiscoveryService } from '@nestjs/core';
import { Refused } from '../core/refused.js';
import type { ManagedResource, MetricName, Recommendation, ResourceKind, Series, TimeRange } from '../core/types.js';

export interface CostRuleInput {
  resource: ManagedResource;
  series: Series[];
  range: TimeRange;
  /** Set when the data can only speak against a change: then it does not matter how much of it there is. */
  gapsAllowed?: true;
}

export type Proposal = Omit<Recommendation, 'resource'>;

/** Knows one way to make one kind of resource cheaper. Mark the class with `@CostRuleFor` and list it as a provider. */
export interface CostRule {
  /** Everything `evaluate` and the guards it returns may look at. Nothing else is fetched. */
  readonly metrics: readonly MetricName[];
  /** Throws `Refused` when the resource should be left alone. Any other error counts as a failure of the rule. */
  evaluate(input: CostRuleInput): Proposal;
}

/** `order`, 0 by default, must differ between the rules of a kind. The lowest wins ties and explains refusals. */
export const CostRuleFor = DiscoveryService.createDecorator<{ kind: ResourceKind; order?: number }>();

/** The rule is for another type of the same kind. Its refusal only counts if every rule says so. */
export class NotApplicable extends Refused {}
