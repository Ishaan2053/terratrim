import { Inject, Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ScanService } from '../changes/scan.service.js';
import {
  CATALOG,
  type Catalog,
  CHANGE_STORE,
  type ChangeStore,
  CLOCK,
  type Clock,
  FORGE,
  type Forge,
} from '../core/ports.js';
import type { Change } from '../core/types.js';
import { toCents, totalSaving } from '../core/values.js';
import { EVENT, type WorkflowFailure } from '../events/events.js';
import { applyEdits } from '../terraform/edit.js';
import { unifiedDiff } from '../text/diff.js';
import type { ScanReport } from './scan-report.js';

/** Runs one scan and describes what it found. */
@Injectable()
export class ScanReporter {
  private readonly errors: ScanReport['errors'] = [];

  constructor(
    @Inject(ScanService) private readonly scanner: ScanService,
    @Inject(CHANGE_STORE) private readonly store: ChangeStore,
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(CATALOG) private readonly catalog: Catalog,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @OnEvent(EVENT.failure)
  onFailure({ about, message }: WorkflowFailure): void {
    this.errors.push({ address: about.address ?? '', message });
  }

  async run(): Promise<ScanReport> {
    await this.scanner.scan();
    const findings = await Promise.all(this.store.list().map((change) => this.describe(change)));
    return {
      scannedAt: new Date(this.clock.now()).toISOString(),
      pricesFrom: this.catalog.publishedAt,
      totalMonthlySavingUsd: toCents(findings.reduce((sum, finding) => sum + finding.monthlySavingUsd, 0)),
      findings,
      // Failures are listed apart: they say nothing about whether the resource is the right size.
      refusals: this.store.refusals().filter(({ code }) => code !== 'evaluation-failed'),
      errors: this.errors,
    };
  }

  private async describe(change: Change): Promise<ScanReport['findings'][number]> {
    const files = await this.forge.readFiles(change.baseCommit);
    const edited = applyEdits(files, change.plan.edits);
    return {
      addresses: change.plan.affected,
      monthlySavingUsd: toCents(totalSaving(change.recommendations)),
      changes: change.recommendations.flatMap(({ resource, changes }) =>
        changes.map((step) => ({ address: resource.address, ...step })),
      ),
      evidence: change.recommendations.flatMap(({ resource, evidence }) =>
        evidence.map((item) => ({ address: resource.address, ...item })),
      ),
      caveats: [...new Set(change.recommendations.flatMap(({ caveats }) => caveats))],
      trail: change.plan.trail,
      diff: [...edited].map(([path, after]) => unifiedDiff(path, files.get(path) ?? '', after)).join(''),
    };
  }
}
