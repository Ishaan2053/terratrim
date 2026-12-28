import { Inject, Injectable } from '@nestjs/common';
import { InventoryService } from '../changes/inventory.service.js';
import { ResourceEvaluator } from '../changes/resource-evaluator.js';
import { SourcePlanner } from '../changes/source-planner.js';
import { FORGE, type Forge } from '../core/ports.js';
import type { ManagedResource, ResourceKind, TraceHop } from '../core/types.js';
import { toCents } from '../core/values.js';
import { ADVICE } from './advice.js';
import type { Explanation } from './explanation.js';
import type { ScanReport } from './scan-report.js';
import { ScanReporter } from './scan-reporter.js';

const SIZE: Record<ResourceKind, string> = { ec2: 'instance_type', rds: 'instance_class', ebs: 'type' };
const ROOT_VOLUME = '.root_block_device[0]';
const MAX_SUGGESTIONS = 10;

/** Says why one resource is or is not changed. The answer is that of a whole scan, because resources can share a value. */
@Injectable()
export class Explainer {
  constructor(
    @Inject(ScanReporter) private readonly reporter: ScanReporter,
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(InventoryService) private readonly inventory: InventoryService,
    @Inject(ResourceEvaluator) private readonly evaluator: ResourceEvaluator,
    @Inject(SourcePlanner) private readonly planner: SourcePlanner,
  ) {}

  async explain(wanted: string): Promise<Explanation> {
    const resources = await this.inventory.load();
    const resource = find(resources, wanted);
    const { address } = resource;
    const volume = address + ROOT_VOLUME;
    const rootVolume = resources.some((other) => other.address === volume) ? volume : null;

    const report = await this.reporter.run();
    const finding = report.findings.find(({ addresses }) => addresses.includes(address));
    if (finding) return { ...explainFinding(finding, address), rootVolume };

    const unknown = { address, proposal: null, trail: [], sourceProblem: null, changesTogetherWith: [], diff: null };
    const refusal = report.refusals.find((item) => item.address === address);
    if (!refusal) {
      const detail = report.errors.find((item) => item.address === address)?.message ?? 'The scan did not reach it';
      const reason = { code: 'evaluation-failed', detail, advice: ADVICE['evaluation-failed'] } as const;
      return { ...unknown, outcome: 'not-checked', reason, rootVolume };
    }
    const proposal = await this.measure(resource);
    const attribute = proposal?.changes.find(({ from }) => from !== null)?.attribute ?? SIZE[resource.kind];
    const { trail, problem } = await this.trace(resource, attribute, resources);
    const { code, detail } = refusal;
    return {
      ...unknown,
      outcome: 'left-alone',
      reason: { code, detail, advice: ADVICE[code] },
      proposal,
      trail,
      sourceProblem: problem === detail ? null : problem,
      rootVolume,
    };
  }

  /** What the rules alone would do. A refusal does not keep it. */
  private async measure(resource: ManagedResource): Promise<Explanation['proposal']> {
    const result = await this.evaluator.evaluate(resource);
    if (!result.ok) return null;
    const { changes, monthlySavingUsd, evidence, caveats } = result.recommendation;
    return { changes, monthlySavingUsd: toCents(monthlySavingUsd), evidence, caveats };
  }

  /**
   * Asks the planner for an edit as if the size had to change. Every resource of the same size asks too, so that sharing
   * a value does not stop it.
   */
  private async trace(
    resource: ManagedResource,
    attribute: string,
    resources: ManagedResource[],
  ): Promise<{ trail: TraceHop[]; problem: string | null }> {
    const from = resource.attributes[attribute];
    if (typeof from !== 'string' && typeof from !== 'number')
      return { trail: [], problem: `The state has no ${attribute} for it` };
    const alike = resources.filter(({ kind, attributes }) => kind === resource.kind && attributes[attribute] === from);
    const { plans, refusals } = await this.planner.plan({
      files: await this.forge.readFiles(await this.forge.headCommit()),
      resources,
      recommendations: alike.map((item) => ({
        resource: item,
        changes: [{ attribute, from, to: typeof from === 'number' ? from + 1 : `${from}-changed` }],
        monthlySavingUsd: 0,
        evidence: [],
        caveats: [],
        guards: [],
      })),
    });
    const plan = plans.find(({ recommendations }) => recommendations.some((item) => item.resource === resource));
    const refusal = refusals.find(({ address }) => address === resource.address);
    return { trail: plan?.plan.trail ?? [], problem: refusal?.detail ?? null };
  }
}

function explainFinding(finding: ScanReport['findings'][number], address: string): Omit<Explanation, 'rootVolume'> {
  const own = <T extends { address: string }>(items: T[]) =>
    items.filter((item) => item.address === address).map(({ address: _, ...rest }) => rest);
  return {
    address,
    outcome: 'change',
    reason: null,
    proposal: {
      changes: own(finding.changes),
      monthlySavingUsd: finding.monthlySavingUsd,
      evidence: own(finding.evidence),
      caveats: finding.caveats,
    },
    trail: finding.trail,
    sourceProblem: null,
    changesTogetherWith: finding.addresses.filter((other) => other !== address),
    diff: finding.diff,
  };
}

/** Shells remove the quotes in `module.a["b"]` unless the whole address is quoted. */
const unquoted = (address: string): string => address.replace(/["'\\]/g, '');

function find(resources: ManagedResource[], wanted: string): ManagedResource {
  const found = resources.find(({ address }) => unquoted(address) === unquoted(wanted));
  if (found) return found;
  const addresses = resources.map(({ address }) => address).sort();
  const type = /aws_\w+/.exec(wanted)?.[0] ?? '';
  const alike = addresses.filter((address) => address.includes(type));
  const listed = alike.length > 0 ? alike : addresses;
  const rest = listed.length > MAX_SUGGESTIONS ? [`  and ${listed.length - MAX_SUGGESTIONS} more`] : [];
  throw new Error(
    [
      `"${wanted}" is not an EC2 instance, RDS database or EBS volume in the state.`,
      ...(listed.length > 0
        ? ['The state has:', ...listed.slice(0, MAX_SUGGESTIONS).map((address) => `  ${address}`), ...rest]
        : ['It has none of these at all. Is it the state of this root module?']),
    ].join('\n'),
  );
}
