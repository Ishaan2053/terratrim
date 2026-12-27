import { Test } from '@nestjs/testing';
import { AnalysisModule } from '../../src/analysis/analysis.module.js';
import { CostAnalysisService } from '../../src/analysis/cost-analysis.service.js';
import { CATALOG, type Catalog } from '../../src/core/ports.js';

/** The analysis module on its own, by default with the shipped catalog. */
export async function createAnalysis(catalog?: Catalog): Promise<CostAnalysisService> {
  let builder = Test.createTestingModule({ imports: [AnalysisModule] });
  if (catalog) builder = builder.overrideProvider(CATALOG).useValue(catalog);
  const module = await builder.compile();
  await module.init();
  return module.get(CostAnalysisService, { strict: false });
}
