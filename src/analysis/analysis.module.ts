import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { CatalogModule } from '../aws/catalog.module.js';
import { CostAnalysisService } from './cost-analysis.service.js';
import { CostRuleRegistry } from './cost-rule.registry.js';
import { JUDGE, judge } from './judge.js';
import { Ec2GenerationRule } from './rules/ec2-generation.rule.js';
import { Ec2RightsizingRule } from './rules/ec2-rightsizing.rule.js';
import { Gp3MigrationRule } from './rules/gp3-migration.rule.js';
import { Gp3ProvisioningRule } from './rules/gp3-provisioning.rule.js';
import { RdsRightsizingRule } from './rules/rds-rightsizing.rule.js';

@Module({
  imports: [DiscoveryModule, CatalogModule],
  providers: [
    Ec2RightsizingRule,
    Ec2GenerationRule,
    RdsRightsizingRule,
    Gp3MigrationRule,
    Gp3ProvisioningRule,
    CostRuleRegistry,
    CostAnalysisService,
    { provide: JUDGE, useValue: judge },
  ],
  exports: [CostAnalysisService, JUDGE],
})
export class AnalysisModule {}
