import { Inject, Injectable } from '@nestjs/common';
import type { MetricName, ResourceKind, RuleResult } from '../core/types.js';
import { type CostRule, type CostRuleInput, type Proposal, Refused } from './cost-rule.js';
import { CostRuleRegistry } from './cost-rule.registry.js';

export interface AnalysisInput extends CostRuleInput {
  /** As seen live. They can take a resource out of our hands, whatever its kind. */
  tags: Record<string, string>;
}

@Injectable()
export class CostAnalysisService {
  constructor(@Inject(CostRuleRegistry) private readonly rules: CostRuleRegistry) {}

  metricsFor(kind: ResourceKind): readonly MetricName[] {
    return [...new Set(this.rules.for(kind).flatMap((rule) => rule.metrics))];
  }

  evaluate({ tags, ...input }: AnalysisInput): RuleResult {
    const { resource } = input;
    try {
      rejectForeign(tags);
      // Only from state, because the live tags of a root volume are not those of the instance it belongs to.
      rejectForeign(resource.attributes['instance_tags']);
      return { ok: true, recommendation: { resource, ...best(this.rules.for(resource.kind), input) } };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { ok: false, refusal: { address: resource.address, code: error.code, detail: error.detail } };
    }
  }
}

/**
 * One change at a time, so that a regression has one cause: the largest saving wins. Rules come in their declared order,
 * which settles ties and decides whose refusal is reported when every rule refuses.
 */
function best(rules: readonly CostRule[], input: CostRuleInput): Proposal {
  let winner: Proposal | undefined;
  let refused: Refused | undefined;
  for (const rule of rules) {
    try {
      const proposal = rule.evaluate(input);
      if (!winner || proposal.monthlySavingUsd > winner.monthlySavingUsd) winner = proposal;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      refused ??= error;
    }
  }
  if (winner) return winner;
  throw refused ?? new Error(`No cost rule for ${input.resource.kind}`);
}

function rejectForeign(tags: unknown): void {
  if (typeof tags !== 'object' || tags === null) return;
  const all = new Map<string, unknown>(Object.entries(tags));
  if (all.get('terratrim:ignore') === 'true') throw new Refused('already-right-sized', 'opted out by tag');
  const group = all.get('aws:autoscaling:groupName');
  if (group !== undefined) throw new Refused('autoscaled', `Managed by Auto Scaling group ${group}`);
}
