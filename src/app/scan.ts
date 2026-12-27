import { ChangeEngine } from '../change/engine.js';
import { SqliteChangeStore } from '../change/store.js';
import type { Catalog, Clock, Cloud, StateSource } from '../core/ports.js';
import type { Change, Refusal } from '../core/types.js';
import { LocalForge } from '../local/forge.js';
import { applyEdits } from '../terraform/edit.js';
import { unifiedDiff } from '../text/diff.js';
import { indent, type Paint, paintDiff, printable, usd, wrap } from '../text/terminal.js';
import { type AppConfig, engineConfig } from './config.js';
import { savingOf } from './views.js';

export interface ScanInput {
  config: AppConfig;
  /** The repository, not only the root module: local modules may live next to it. */
  dir: string;
  cloud: Cloud;
  stateSource: StateSource;
  catalog: Catalog;
  clock: Clock;
}

export interface ScanReport {
  scannedAt: string;
  pricesFrom: string;
  totalMonthlySavingUsd: number;
  findings: {
    addresses: string[];
    monthlySavingUsd: number;
    changes: { address: string; attribute: string; from: string | number | null; to: string | number }[];
    evidence: { address: string; label: string; observed: string; projected?: string; limit?: string }[];
    caveats: string[];
    trail: { file: string; line: number; description: string }[];
    diff: string;
  }[];
  refusals: Refusal[];
  /** Resources that could not be checked, which says nothing about whether they are the right size. */
  errors: { address: string; message: string }[];
}

/** One look at a local directory with the same engine that `serve` uses. Nothing is stored or opened. */
export async function scan({ config, dir, cloud, stateSource, catalog, clock }: ScanInput): Promise<ScanReport> {
  const store = new SqliteChangeStore(':memory:');
  const forge = new LocalForge(dir);
  const errors: ScanReport['errors'] = [];
  try {
    const engine = new ChangeEngine({
      cloud,
      forge,
      stateSource,
      store,
      catalog,
      clock,
      config: { ...engineConfig(config), dryRun: true },
      onEvent: (event) => {
        if (event.kind === 'error') errors.push({ address: event.address ?? '', message: event.message });
      },
    });
    await engine.scan();

    const failed = new Set(errors.map(({ address }) => address));
    const refusals = store.refusals().filter(({ address }) => !failed.has(address));
    const findings = await Promise.all(store.list().map((change) => finding(change, forge)));
    return {
      scannedAt: new Date(clock.now()).toISOString(),
      pricesFrom: catalog.publishedAt,
      totalMonthlySavingUsd: Math.round(findings.reduce((sum, f) => sum + f.monthlySavingUsd, 0) * 100) / 100,
      findings,
      refusals,
      errors,
    };
  } finally {
    store.close();
  }
}

/** True if there was something to check and none of it could be, which usually means missing AWS access. */
export function failedCompletely({ findings, refusals, errors }: ScanReport): boolean {
  return errors.length > 0 && findings.length === 0 && refusals.length === 0;
}

async function finding(change: Change, forge: LocalForge): Promise<ScanReport['findings'][number]> {
  const files = await forge.readFiles(change.baseCommit);
  const edited = applyEdits(files, change.plan.edits);
  return {
    addresses: change.plan.affected,
    monthlySavingUsd: savingOf(change),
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

export function renderScan(report: ScanReport, paint: Paint, width: number): string {
  const { findings, refusals, errors, totalMonthlySavingUsd } = report;
  const out: string[] = [];
  const line = (text = '') => out.push(text);
  const paragraph = (text: string, pad: string) => line(pad + wrap(printable(text), width, pad));

  if (findings.length + refusals.length + errors.length === 0) {
    return 'The state holds no EC2 instances, RDS databases or EBS volumes.\n';
  }
  if (findings.length > 0) {
    line(
      paint('bold', `${findings.length} ${findings.length === 1 ? 'finding' : 'findings'}, `) +
        paint('green', `about ${usd(totalMonthlySavingUsd)} a month at on-demand list prices`),
    );
  } else if (!failedCompletely(report)) line(paint('bold', 'No savings found'));

  for (const item of findings) {
    line();
    line(
      `${paint('bold', printable(item.addresses.join(', ')))}  ${paint('green', `${usd(item.monthlySavingUsd)}/month`)}`,
    );
    for (const { address, label, observed, projected, limit } of item.evidence) {
      const name = item.addresses.length > 1 ? `${address} ${label}` : label;
      const then = projected ? `, expected ${projected}` : '';
      paragraph(`${name}: ${observed}${then}${limit ? ` (limit ${limit})` : ''}`, '  ');
    }
    paragraph(`Set at: ${item.trail.map((hop) => `${hop.description} (${hop.file}:${hop.line})`).join(' <- ')}`, '  ');
    line(indent(paintDiff(item.diff.trimEnd(), paint), '  '));
    for (const caveat of item.caveats) paragraph(`- ${caveat}`, '  ');
  }

  if (refusals.length > 0) {
    line();
    line(paint('bold', 'Left alone'));
    for (const { address, code, detail } of refusals) {
      line(`  ${printable(address)} ${paint('dim', `(${code})`)}`);
      paragraph(detail, '    ');
    }
  }
  if (errors.length > 0) {
    line();
    line(paint('red', 'Could not be checked'));
    // One missing permission fails every resource in the same way.
    for (const [message, items] of Map.groupBy(errors, (error) => error.message)) {
      for (const { address } of items) line(`  ${printable(address)}`);
      paragraph(message, '    ');
    }
  }
  return `${out.join('\n')}\n`;
}
