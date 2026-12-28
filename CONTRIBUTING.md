# Contributing

Read [docs/design.md](docs/design.md) first. It explains the workflow and the modules, and has step-by-step instructions for
[adding a cost rule](docs/design.md#adding-a-cost-rule) and [adding a state](docs/design.md#adding-a-state).

## Setting up

You need Node 24 or later. Go and Terraform are optional.

```sh
npm ci
npm run demo
```

The demo needs no AWS account, GitHub token or Terraform. To run the service itself, set what
`node dist/main.js serve --help` lists and use `npm run start:dev`, which restarts on every change.

## Checks

| Command | What it checks |
|---|---|
| `npm run lint` | Formatting and lint. `npm run format` fixes most of it |
| `npm run typecheck` | Types, including tests and scripts |
| `npm test` | All tests. `npm test -- test/analysis` runs one folder. It builds first, because some tests run the built program. `npx vitest` alone uses the last build |

CI runs these on every pull request, with the tests on Linux, Windows and macOS. It also runs the checks below.

**The HCL parser against HashiCorp's.** `npm test` includes this when Go is installed and skips it otherwise. To make a missing Go
an error, and to search further than usual:

```sh
REQUIRE_HCL_ORACLE=1 HCL_RUNS=20000 HCL_SEED=7 npm test -- test/hcl
```

**The tracer against Terraform.** `npm test` includes two comparisons when Terraform is installed and `TF_PLUGIN_CACHE_DIR` names an
existing directory, because the AWS provider takes 800 MB. They use no credentials, and the provider gets a local address instead of AWS.
Run one of them alone first to fill an empty cache, which Terraform cannot do twice at once.

- `oracle.test.ts` plans many small configurations as new resources, before and after our edits, and compares what changed with what we
  said would change.
- `updates.test.ts` makes up a state in which the same resources exist, and plans the edits as updates. It also forces the edits that we
  refuse, and requires that Terraform would then do more than we would have said, or nothing. A new rule that refuses an edit because of
  what Terraform does with it needs a case in `test/terraform/updates.ts`.

To make a missing Terraform an error, and to search further than usual (`TERRAFORM_RUNS` is only for the first one):

```sh
REQUIRE_TERRAFORM_ORACLE=1 TERRAFORM_RUNS=300 TERRAFORM_SEED=7 npm test -- test/terraform/oracle.test.ts test/terraform/updates.test.ts
```

**The workflow against GitHub.com.** CI does not run this, so run it when you change `src/github` or how pull requests are opened. It
needs a private repository that has a first commit and is there for nothing else, and a token that can write to it. It leaves the default
branch alone and deletes its own branches, but the merged and closed pull requests stay. It takes about six minutes.

```sh
LIVE_GITHUB_REPO=you/terratrim-live-test GITHUB_TOKEN=... npm test -- test/live
```

**Terraform on our edits.** This applies the planned edits to a copy of `examples/shop`. It needs Terraform and downloads the AWS
provider, but uses no credentials.

```sh
npm run build
mkdir -p .tmp && cp -R examples/shop .tmp/shop
terraform -chdir=.tmp/shop init -backend=false
node scripts/edit-example.ts .tmp/shop
terraform -chdir=.tmp/shop fmt -check -recursive
terraform -chdir=.tmp/shop validate
```

**The Docker image.**

```sh
docker build --tag terratrim .
bash scripts/smoke-image.sh terratrim
bash scripts/smoke-compose.sh   # uses the image, and needs a checkout without a .env
```

## Rules of the house

- A wrong pull request costs more trust than a missed saving. When a rule or the tracer is not sure, it refuses and says why.
- AWS access stays read-only.
- Every message names what is wrong and what to do next, and never repeats a value that may be a secret.
- A new refusal code needs an entry in `src/cli/advice.ts`, which `terratrim explain` prints.
- A bug fix comes with a test that fails without it. A new external effect in the workflow comes with a crash scenario in
  `test/changes`.
- Inject ports and classes with an explicit `@Inject(...)`. The test transform does not reliably emit the type metadata that Nest
  would otherwise use.
- Comments say why, not what.
- Add a line under *Unreleased* in [CHANGELOG.md](CHANGELOG.md) when users will notice the change.

## Prices

`data/catalog.json` is generated. Do not edit it by hand: run `node scripts/build-catalog.ts`, which downloads the public AWS price
lists. A workflow compares the file with the current prices every Monday and opens an issue that lists what changed.

## Security

Do not report vulnerabilities in a public issue. See [SECURITY.md](SECURITY.md).
