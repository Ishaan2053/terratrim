import { Injectable, type Provider } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { type CostRule, CostRuleFor, type Proposal } from '../../src/analysis/cost-rule.js';
import { CostRuleRegistry } from '../../src/analysis/cost-rule.registry.js';
import type { ResourceKind } from '../../src/core/types.js';

function rule(name: string, kind: ResourceKind) {
  const type = {
    [name]: class implements CostRule {
      readonly metrics = ['cpu_percent'] as const;
      evaluate(): Proposal {
        throw new Error('not called');
      }
    },
  }[name]!;
  Injectable()(type);
  CostRuleFor({ kind })(type);
  return type;
}

async function start(...rules: Provider[]) {
  const module = await Test.createTestingModule({
    imports: [DiscoveryModule],
    providers: [CostRuleRegistry, ...rules],
  }).compile();
  await module.init();
  return module.get(CostRuleRegistry);
}

it('finds the rule for each kind', async () => {
  const Rds = rule('Rds', 'rds');
  const registry = await start(rule('Ec2', 'ec2'), Rds, rule('Ebs', 'ebs'));
  expect(registry.for('rds')).toEqual([expect.any(Rds)]);
});

it('refuses to start with a missing, repeated or unknown kind', async () => {
  await expect(start(rule('Ec2', 'ec2'))).rejects.toThrow('No cost rule for rds, ebs');
  await expect(start(rule('One', 'ec2'), rule('Two', 'ec2'))).rejects.toThrow('Two cost rules for ec2: One and Two');
  await expect(start(rule('Odd', 'lambda' as ResourceKind))).rejects.toThrow('Odd is a cost rule for "lambda"');
});
