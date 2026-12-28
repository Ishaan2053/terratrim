import type { AttributeChange, Evidence, Refusal, TraceHop } from '../core/types.js';
import { splitTrail, usd } from '../core/values.js';
import { indent, type Paint, paintDiff, printable, wrap } from '../text/terminal.js';
import { evidenceText } from './scan-report.js';

export interface Explanation {
  address: string;
  outcome: 'change' | 'left-alone' | 'not-checked';
  /** Null for a change. */
  reason: { code: Refusal['code']; detail: string; advice: string } | null;
  /** What the measurements support. Also set if only the source stands in the way. */
  proposal: { changes: AttributeChange[]; monthlySavingUsd: number; evidence: Evidence[]; caveats: string[] } | null;
  /** From the attribute to the literal that sets it. Empty if it cannot be followed. */
  trail: TraceHop[];
  /** Why it cannot be followed, unless that is the reason already. */
  sourceProblem: string | null;
  changesTogetherWith: string[];
  diff: string | null;
  /** An instance and its root volume are judged apart. */
  rootVolume: string | null;
}

export function renderExplanation(explanation: Explanation, paint: Paint, width: number): string {
  const { address, outcome, reason, proposal, trail, sourceProblem, changesTogetherWith, diff } = explanation;
  const out: string[] = [];
  const paragraph = (text: string, pad: string) => out.push(pad + wrap(printable(text), width, pad));
  const section = (title: string, lines: readonly string[]) => {
    if (lines.length === 0) return;
    out.push('', `  ${paint('bold', title)}`);
    for (const line of lines) paragraph(line, '    ');
  };
  const steps = proposal?.changes
    .map(({ attribute, from, to }) => `${attribute} ${from ?? 'not set'} -> ${to}`)
    .join(', ');
  const together = changesTogetherWith.length > 0 ? ' together' : '';
  const saves = proposal && `saves about ${usd(proposal.monthlySavingUsd)} a month${together}`;

  out.push(paint('bold', printable(address)));
  if (outcome === 'change') out.push(`  ${paint('green', printable(`Would change: ${steps}, ${saves}`))}`);
  else if (reason) {
    const title = outcome === 'left-alone' ? `Left alone: ${reason.code}` : 'Could not be checked';
    out.push(`  ${paint(outcome === 'left-alone' ? 'yellow' : 'red', title)}`);
    paragraph(reason.detail, '  ');
    if (proposal) paragraph(`The measurements support ${steps}, which ${saves}.`, '  ');
    section('What you can do', [reason.advice]);
  }
  section('Evidence', proposal?.evidence.map(evidenceText) ?? []);
  section(
    'Where the value is set',
    trail.length > 0
      ? splitTrail(trail).flatMap((steps) =>
          steps.map(({ file, line, description }, index) => `${index + 1}. ${file}:${line} ${description}`),
        )
      : sourceProblem
        ? [`Could not be traced: ${sourceProblem}`]
        : [],
  );
  section('Changes together with', changesTogetherWith);
  if (diff) out.push('', `  ${paint('bold', 'The edit')}`, indent(paintDiff(diff.trimEnd(), paint), '    '));
  if (outcome === 'change') section('Before you merge', proposal?.caveats.map((caveat) => `- ${caveat}`) ?? []);
  if (explanation.rootVolume) {
    out.push('');
    paragraph(`Its root volume is judged on its own, as ${explanation.rootVolume}`, '  ');
  }
  return `${out.join('\n')}\n`;
}
