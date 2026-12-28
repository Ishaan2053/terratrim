import type { RefusalCode } from '../core/types.js';

/** What a person can do about each refusal. The refusal itself says what was found. */
export const ADVICE: Record<RefusalCode, string> = {
  'already-right-sized': 'Nothing. The size fits the load, or the resource opted out with the tag terratrim:ignore.',
  'insufficient-data':
    'Wait until there are 14 days of metrics at the current size and performance, without large gaps. docs/rules.md says which data counts.',
  'evaluation-failed': 'Look at the message, fix the cause and run this again.',
  'missing-memory-metric':
    'Install the CloudWatch agent on the instance (Linux only) and let it publish memory use, then wait 14 days.',
  burstable: 'Compare the CPU credit balance with the load by hand. Terratrim does not judge t and flex types.',
  autoscaled: 'Change the size in the launch template of the Auto Scaling group, by hand.',
  'local-storage': 'Check by hand what is on the local disks. A smaller type has fewer or none.',
  'unsupported-engine': 'Size it by hand. Only MySQL, PostgreSQL and MariaDB have rules.',
  'unknown-type': 'Size it by hand. The price catalog or the state lacks what a rule needs.',
  'no-saving': 'Nothing. If the saving is only too small for you to see, lower minMonthlySavingUsd.',
  'untraceable-expression':
    'If the message does not say what to do, set the value with a plain literal, directly or through variables, locals, maps and local modules. Or change it by hand.',
  'remote-module': 'Change the size where the module is maintained, or through an argument in your own code, by hand.',
  'ignored-by-lifecycle': 'Remove the attribute from ignore_changes if Terraform should manage it again.',
  drift: 'Run terraform plan, and bring source and state together before changing the size.',
  'shared-source':
    'Look at the place in the message. A map entry should be read with a fixed key, such as var.sizes["web"]. Otherwise give this resource a variable or local of its own, so that it can change alone.',
  'parse-error': 'Run terraform validate, and fix the file it names.',
};
