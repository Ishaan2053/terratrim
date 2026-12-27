import type { Refusal } from '../core/types.js';
import { usd } from '../core/values.js';
import { indent, type Paint, paintDiff, printable, wrap } from '../text/terminal.js';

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

/** True if there was something to check and none of it could be, which usually means missing AWS access. */
export function failedCompletely({ findings, refusals, errors }: ScanReport): boolean {
  return errors.length > 0 && findings.length === 0 && refusals.length === 0;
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
