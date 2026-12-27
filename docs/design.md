# Terratrim design

Terratrim finds oversized AWS resources, opens a pull request that fixes the Terraform that sized them, and after
deployment watches the resource. If health degrades it opens a revert pull request.

## Goals

- Change source, never infrastructure. AWS access is read-only and Terratrim never runs `terraform apply`.
- Refuse when unsure, and say why. A wrong pull request costs more trust than a missed saving.
- Survive a crash at any point without a duplicate pull request or a lost watch.
- Run as one process with no other services: Node and a SQLite file.

## Non-goals

Other clouds, Kubernetes, reserved instances and savings plans, automatic merging, a large dashboard, multi-tenancy.

## Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| Comment on pull requests with cost estimates | Crowded, and only sees changes people already make | No |
| Resize through the AWS API | Fast, but creates drift that the next apply undoes | No |
| Edit the Terraform and verify after deployment | Needs source tracing and a durable workflow | Chosen |

## Tracing rules

1. Start at the resource block for a state address and follow the attribute: literal, `var.x`, `local.x`, module arguments.
2. Variable precedence in the root module follows Terraform: `terraform.tfvars`, then `*.auto.tfvars` in name order, then
   explicitly configured var files, then the default. A configured var file is looked up from the repository root first,
   then from the root module.
3. Every other expression is refused: conditionals, calls, templates, indexing, `each.value`, data sources.
4. The value found in source must equal the value in state. Otherwise it is drift, and refused.
5. The edit location is then searched in reverse. Every managed resource whose value flows from it must have the same
   recommendation. Any other use of the same variable or local that cannot be followed is a refusal.
6. After editing, the new files are parsed and traced again. The result must be the target value and nothing else may differ.

## Safety rules

- EC2 needs a memory metric (CloudWatch agent). Without one it is refused, because CPU alone cannot justify a smaller size.
- At least 14 days of data covering 90% of the periods.
- One size step at a time, in the same family.
- Burstable, autoscaled and local-storage instances are refused.
- Utilisation is expected to rise after a downsize. The watch compares against the *projection*, not the old baseline.
- gp3 volumes always get an explicit `iops`. The AWS provider otherwise sends the gp2 figure from state, which gp3 may
  reject or charge for. This comes from reading the provider source, not from a real apply.
- Missing data is never read as healthy: the change ends as `inconclusive`, not `verified`.

## Durable workflow

SQLite holds each change and its state. External effects are idempotent by construction: the change id is a hash of its
content, the branch name derives from the id, and opening a pull request first looks for one on that branch. A crash between an
effect and its record is repaired by repeating the effect. An expiring lease stops two processes from ticking at once.

A regressed change normally ends through its revert pull request. If a person has already restored the source it ends as
`reverted`, and if someone has resized the resource by hand it ends as `superseded`. Otherwise it stays `regressed`, with a
note, until somebody acts.

The store keeps one repository per database: change ids do not include the repository name.

One case needs a person: if a crash leaves a branch without a pull request and the base then changes the same file, the
branch no longer matches the new plan. Terratrim leaves it alone and logs an error on each tick until it is deleted.

## Module map

| Path | Exports | May import |
|---|---|---|
| `src/core` | types and ports | nothing |
| `src/hcl` | `parseHcl(path, text): HclFile` | nothing |
| `src/terraform/state.ts` | `parseState(doc: unknown, fallbackRegion: string): ManagedResource[]` | core |
| `src/terraform/trace.ts` | `planEdits(input: { files: FileSet; rootDir: string; varFiles: string[]; resources: ManagedResource[]; recommendations: Recommendation[] }): { plans: { recommendations: Recommendation[]; plan: PlannedEdit }[]; refusals: Refusal[] }` | core, hcl |
| `src/terraform/edit.ts` | `applyEdits(files: FileSet, edits: SourceEdit[]): FileSet` (changed files only); `planRevert(base: FileSet, edits: SourceEdit[], head: FileSet): FileSet \| null` (null if the edited lines have since changed) | core |
| `src/terraform/trace.ts` | also `resolveAttribute(source, resource, name): ResolvedValue`, used by the simulated apply | core, hcl |
| `src/terraform/files.ts` | `isTerraformPath(path)`: files that can affect a configuration, including those we only detect | nothing |
| `src/terraform/state-source.ts` | `FileStateSource(paths: string[])`, `S3StateSource(client, uris: string[])` | core |
| `src/aws/catalog.ts` | `loadCatalog(path?: string): Catalog` | core |
| `src/aws/cloud.ts` | `AwsCloud(config: { fallbackRegion: string })`, implements `Cloud` | core |
| `src/analysis/evaluate.ts` | `METRICS: Record<ResourceKind, MetricName[]>`; `evaluate(input: { resource: ManagedResource; tags: Record<string, string>; series: Series[]; range: TimeRange; catalog: Catalog }): RuleResult` | core |
| `src/analysis/judge.ts` | `judge(input: { guards: Guard[]; series: Series[]; deployedAt: number; now: number; soakMs: number; deadlineMs: number }): { verdict: 'healthy' \| 'regressed' \| 'waiting' \| 'inconclusive'; reason: string }` | core |
| `src/change/store.ts` | `EngineStore`, the store port plus the bookkeeping the engine needs; `SqliteChangeStore(path: string)` implements it | core |
| `src/change/engine.ts` | `ChangeEngine` with `scan(): Promise<void>` and `advance(): Promise<void>` | core, terraform, analysis |
| `src/change/pr-text.ts` | `renderChangePr(change)`, `renderRevertPr(change)`: `{ title; body; commitMessage }` | core |
| `src/github/forge.ts` | `GitHubForge(octokit, config: { owner; repo; baseBranch; rootDir })` implements `Forge` | core, terraform |
| `src/local/forge.ts` | `LocalForge(dir)`, a read-only `Forge` over a directory | core, terraform |
| `src/text` | diffs, three-way merge and terminal output | nothing |
| `src/sim` | simulated `Cloud`, `Forge`, `Clock` and the demo | all |
| `src/app` | config, Nest modules, HTTP API, CLI | all |

## Simulation

`src/sim` stands in for the world around the engine: an AWS account, a repository, a deploy pipeline and a clock. The engine
gets the same ports as in production and nothing else. Load is defined in absolute units (busy cores, GiB), so a smaller
instance shows higher percentages because it is smaller, not because a script says so. The pretend `terraform apply` reads
the merged source through the real parser and tracer.

It cannot show that real CloudWatch data, provider behaviour or GitHub responses match our assumptions.

## Application

One NestJS process. `adapters.module.ts` is the only place that binds ports to implementations. Two jobs, `scan` and
`advance`, run one at a time; one that comes due while the other runs waits for it. On shutdown the running job gets ten
seconds, then the database closes. Being killed is safe too.
