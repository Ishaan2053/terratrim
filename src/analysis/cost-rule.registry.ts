import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { RESOURCE_KINDS, type ResourceKind } from '../core/types.js';
import { type CostRule, CostRuleFor } from './cost-rule.js';

interface Entry {
  name: string;
  order: number;
  rule: CostRule;
}

/** Collects the rules at start-up, so that a kind without a rule stops the process rather than a scan. */
@Injectable()
export class CostRuleRegistry implements OnModuleInit {
  private readonly rules = new Map<ResourceKind, readonly CostRule[]>();

  constructor(@Inject(DiscoveryService) private readonly discovery: DiscoveryService) {}

  onModuleInit(): void {
    const found = new Map<ResourceKind, Entry[]>(RESOURCE_KINDS.map((kind) => [kind, []]));
    for (const wrapper of this.discovery.getProviders({ metadataKey: CostRuleFor.KEY })) {
      const { kind, order = 0 } = this.discovery.getMetadataByDecorator(CostRuleFor, wrapper) ?? {};
      const entries = kind && found.get(kind);
      if (!entries) throw new Error(`${wrapper.name} is a cost rule for "${kind}", which is not a resource kind`);
      // Module order must not decide between two rules, so each has to say where it stands.
      const other = entries.find((entry) => entry.order === order);
      if (other) {
        throw new Error(`Two cost rules for ${kind}: ${other.name} and ${wrapper.name} both have order ${order}`);
      }
      entries.push({ name: wrapper.name, order, rule: wrapper.instance as CostRule });
    }
    const missing = RESOURCE_KINDS.filter((kind) => found.get(kind)?.length === 0);
    if (missing.length > 0) throw new Error(`No cost rule for ${missing.join(', ')}`);
    for (const [kind, entries] of found) {
      this.rules.set(
        kind,
        entries.sort((a, b) => a.order - b.order).map(({ rule }) => rule),
      );
    }
  }

  /** In their declared order. */
  for(kind: ResourceKind): readonly CostRule[] {
    const rules = this.rules.get(kind);
    if (!rules) throw new Error(`No cost rule for ${kind}`);
    return rules;
  }
}
