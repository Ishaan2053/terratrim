import { z } from 'zod';
import type { AppConfig } from '../../configuration/config.js';
import type { ChangePosition } from '../../core/ports.js';
import type { Change, ChangeEvent } from '../../core/types.js';
import { toCents, totalSaving } from '../../core/values.js';
import { iso, stateSchema, timeSchema } from '../schema.js';

const DEFAULT_PAGE = 50;
const LARGEST_PAGE = 200;

const cursorSchema = z.string().transform((text, context): ChangePosition => {
  const match = /^(\d{1,15})\.(\d{1,15})$/.exec(Buffer.from(text, 'base64url').toString('latin1'));
  if (match) return { createdAt: Number(match[1]), row: Number(match[2]) };
  context.addIssue('must be the nextCursor of an earlier answer');
  return z.NEVER;
});
const encodeCursor = ({ createdAt, row }: ChangePosition): string =>
  Buffer.from(`${createdAt}.${row}`).toString('base64url');

// Strict, because a misspelt filter would otherwise quietly answer with everything.
export const changesQuerySchema = z.strictObject({
  state: stateSchema.optional().describe('Only changes in this state'),
  limit: z.coerce.number().int().min(1).max(LARGEST_PAGE).default(DEFAULT_PAGE).describe('Changes per page'),
  cursor: cursorSchema.optional().describe('nextCursor of the previous page. Keep the same state filter'),
});
export type ChangesQuery = z.output<typeof changesQuerySchema>;

const scalar = z.union([z.string(), z.number()]);
const pullRequestSchema = z.object({ number: z.int(), url: z.string() }).meta({ id: 'PullRequest' });

const changeSummarySchema = z
  .object({
    id: z.string(),
    state: stateSchema,
    reason: z.string().nullable().describe('Why the change is in this state'),
    monthlySavingUsd: z.number().describe('Estimate at on-demand list prices'),
    resources: z.array(
      z.object({
        address: z.string().meta({ example: 'module.api.aws_instance.web[0]' }),
        region: z.string(),
        changes: z.array(z.object({ attribute: z.string(), from: scalar.nullable(), to: scalar })),
      }),
    ),
    pullRequest: pullRequestSchema.nullable(),
    revertPullRequest: pullRequestSchema.nullable(),
    createdAt: timeSchema,
    updatedAt: timeSchema,
    deployedAt: timeSchema.nullable().describe('When every resource was first seen live at its new size'),
  })
  .meta({ id: 'ChangeSummary' });
export type ChangeSummary = z.output<typeof changeSummarySchema>;

export const changePageSchema = z
  .object({
    changes: z.array(changeSummarySchema),
    unreadable: z.array(z.string()).describe('Ids on this page whose stored data is damaged'),
    nextCursor: z.string().nullable().describe('Null on the last page'),
  })
  .meta({ id: 'ChangePage' });
export type ChangePage = z.output<typeof changePageSchema>;

export const changeDetailSchema = changeSummarySchema
  .extend({
    baseCommit: z.string(),
    mergeCommit: z.string().nullable(),
    trail: z
      .array(z.object({ file: z.string(), line: z.int(), description: z.string() }))
      .describe('From the attribute of the resource to the literal that sets it'),
    evidence: z.array(
      z.object({
        address: z.string(),
        evidence: z.array(
          z.object({
            label: z.string(),
            observed: z.string(),
            projected: z.string().exactOptional(),
            limit: z.string().exactOptional(),
          }),
        ),
        caveats: z.array(z.string()),
        guards: z.array(
          z.object({
            metric: z.string(),
            breachWhen: z.enum(['above', 'below']),
            threshold: z.number(),
            sustainedPoints: z.int(),
            required: z.boolean(),
          }),
        ),
      }),
    ),
    events: z.array(z.object({ at: timeSchema, from: stateSchema.nullable(), to: stateSchema, reason: z.string() })),
  })
  .meta({ id: 'Change' });
export type ChangeDetail = z.output<typeof changeDetailSchema>;

/** Fields are picked by name: resource attributes and tags come from Terraform state and stay out of the API. */
export function toSummary(change: Change, config: AppConfig): ChangeSummary {
  return {
    id: change.id,
    state: change.state,
    reason: change.reason,
    monthlySavingUsd: toCents(totalSaving(change.recommendations)),
    resources: change.recommendations.map(({ resource, changes }) => ({
      address: resource.address,
      region: resource.region,
      changes,
    })),
    pullRequest: pullRequest(change.prNumber, config),
    revertPullRequest: pullRequest(change.revertPrNumber, config),
    createdAt: iso(change.createdAt),
    updatedAt: iso(change.updatedAt),
    deployedAt: change.deployedAt === null ? null : iso(change.deployedAt),
  };
}

export function toDetail(change: Change, events: ChangeEvent[], config: AppConfig): ChangeDetail {
  return {
    ...toSummary(change, config),
    baseCommit: change.baseCommit,
    mergeCommit: change.mergeCommit,
    trail: change.plan.trail,
    evidence: change.recommendations.map(({ resource, evidence, caveats, guards }) => ({
      address: resource.address,
      evidence,
      caveats,
      guards,
    })),
    events: events.map(({ at, from, to, reason }) => ({ at: iso(at), from, to, reason })),
  };
}

export function toPage(changes: ChangeSummary[], unreadable: string[], next: ChangePosition | null): ChangePage {
  return { changes, unreadable, nextCursor: next && encodeCursor(next) };
}

function pullRequest(number: number | null, { repo, githubUrl }: AppConfig) {
  if (number === null || !repo) return null;
  // The API of GitHub Enterprise Server lives below the address people open in a browser.
  const site = (githubUrl ?? 'https://github.com').replace(/\/api\/v3\/?$/, '').replace(/\/+$/, '');
  return { number, url: `${site}/${repo.owner}/${repo.name}/pull/${number}` };
}
