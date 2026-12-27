import { Injectable } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { CostAnalysisService } from '../../src/analysis/cost-analysis.service.js';
import { type CostRule, CostRuleFor, type Proposal } from '../../src/analysis/cost-rule.js';
import { CostRuleRegistry } from '../../src/analysis/cost-rule.registry.js';
import { Refused } from '../../src/core/refused.js';
import type { ResourceKind } from '../../src/core/types.js';
import { RANGE, resource } from './fixtures.js';

type Outcome = number | 'refuses' | 'breaks';

function rule(kind: ResourceKind, order: number, outcome: Outcome) {
  @Injectable()
  @CostRuleFor({ kind, order })
  class Scripted implements CostRule {
    readonly metrics = ['cpu_percent'] as const;
    evaluate(): Proposal {
      if (outcome === 'refuses') throw new Refused('no-saving', `rule ${order}`);
      if (outcome === 'breaks') throw new Error('broken');
      const changes = [{ attribute: 'instance_type', from: 'a', to: `rule ${order}` }];
      return { changes, monthlySavingUsd: outcome, evidence: [], caveats: [], guards: [] };
    }
  }
  return Scripted;
}

/** `outcomes[i]` is what the rule of order i does; `listed` is how the module happens to list them. */
async function decide(outcomes: Outcome[], listed = outcomes.map((_, i) => i)) {
  const module = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [
      CostRuleRegistry,
      CostAnalysisService,
      ...listed.map((i) => rule('ec2', i, outcomes[i]!)),
      rule('rds', 0, 1),
      rule('ebs', 0, 1),
    ],
  }).compile();
  await module.init();
  const result = module
    .get(CostAnalysisService)
    .evaluate({ resource: resource('ec2', {}), tags: {}, series: [], range: RANGE });
  return result.ok ? result.recommendation.changes[0]!.to : result.refusal.detail;
}

it('takes the largest saving, and the lowest order on a tie', async () => {
  expect(await decide([5, 9, 7])).toBe('rule 1');
  expect(await decide([5, 9, 9])).toBe('rule 1');
  expect(await decide(['refuses', 1])).toBe('rule 1');
  expect(await decide(['refuses', 'refuses'])).toBe('rule 0');
});

it('does not hide a broken rule behind a working one', async () => {
  await expect(decide([5, 'breaks'])).rejects.toThrow('broken');
});

it('does not depend on the order in which the module lists the rules', async () => {
  const outcome = fc.oneof(fc.integer({ min: 1, max: 3 }), fc.constant('refuses' as const));
  const listed = fc
    .array(outcome, { minLength: 2, maxLength: 4 })
    .chain((outcomes) =>
      fc.tuple(fc.constant(outcomes), fc.shuffledSubarray([...outcomes.keys()], { minLength: outcomes.length })),
    );
  await fc.assert(
    fc.asyncProperty(listed, async ([outcomes, order]) => {
      expect(await decide(outcomes, order)).toBe(await decide(outcomes));
    }),
    { numRuns: 40 },
  );
});
