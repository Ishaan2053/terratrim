export function overview(command: string): string {
  const usage = [
    ['demo', 'Play the whole workflow on a simulated account. Needs nothing.'],
    ['scan [options]', 'Check a local directory once and print what would change.'],
    ['explain <address>', 'Say why one resource would, or would not, be changed.'],
    ['serve', 'Run continuously against a GitHub repository.'],
  ].map(([args = '', what = '']) => `  ${command} ${args.padEnd(19)} ${what}`);
  return `Terratrim finds oversized AWS resources, fixes the Terraform that sized them, and checks that the cut was safe.

Usage
${usage.join('\n')}
  ${command} --help | --version

New here? Start with "${command} demo".
Run "${command} <command> --help" for details.
`;
}

const SCAN_OPTIONS = `  --state <location>   Terraform state, a file or s3://bucket/key. Repeat for several.
                       For any other backend, run "terraform state pull > terraform.tfstate" first.
  --dir <path>         The repository. Default: the current directory
  --root <path>        The root module, relative to --dir. Default: .
  --var-file <path>    Extra .tfvars file, as passed to terraform. Repeat for several.
  --region <region>    For resources whose state names no region. Default: AWS_REGION, then us-east-1
  --json               Print the result as JSON`;

const COMMAND_HELP: Record<string, (command: string) => string> = {
  demo: (command) => `Usage: ${command} demo

Plays a scan, pull requests, a deployment, a regression and a revert on a virtual clock.
Everything is simulated: no AWS, GitHub or Terraform is used. Set NO_COLOR=1 for plain text.
`,
  scan: (command) => `Usage: ${command} scan --state <location> [options]

Reads Terraform from a local directory, state from a file or S3, and metrics from AWS.
It changes nothing and needs no GitHub access. AWS credentials are found the usual way, for example through
AWS_PROFILE, and only need the read permissions in docs/iam-policy.json.

Options
${SCAN_OPTIONS}

Settings from terratrim.json and TERRATRIM_* variables apply too. Options win over both.
Exits with 0 when the scan worked, whether or not it found something, 1 when it failed, 2 on wrong usage.
`,
  explain: (command) => `Usage: ${command} explain <address> --state <location> [options]

Runs a scan and says why one resource would, or would not, be changed: the reason, the measurements, and where in
the source its size is set. The address is the one Terraform uses, for example
  ${command} explain 'module.service["search"].aws_instance.this' --state terraform.tfstate

Options, the same as for scan
${SCAN_OPTIONS}

Exits with 0 when there is an answer, 1 when the resource is unknown or could not be checked, 2 on wrong usage.
`,
  serve: (command) => `Usage: ${command} serve

Scans on a schedule, opens pull requests, and watches what was deployed. Settings come from terratrim.json in the
current directory and TERRATRIM_* variables, which win. Required:

  TERRATRIM_REPO     GitHub repository, as owner/name
  TERRATRIM_STATE    Terraform state files or s3://bucket/key, separated by commas
  GITHUB_TOKEN       Or GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY_FILE

To tell a webhook or Slack about regressions and other news, set TERRATRIM_WEBHOOK_URL.

It starts as a dry run, which opens nothing. Set TERRATRIM_DRY_RUN=false when you like what you see.
The status page is on http://127.0.0.1:3000. It has no login unless TERRATRIM_API_TOKEN is set, so think before you
set TERRATRIM_HOST. docs/configuration.md lists every setting.
`,
};

export const COMMANDS = Object.keys(COMMAND_HELP);

export function helpFor(subcommand: string, command: string): string | null {
  return Object.hasOwn(COMMAND_HELP, subcommand) ? (COMMAND_HELP[subcommand]?.(command) ?? null) : null;
}
