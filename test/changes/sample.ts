import type { Change } from '../../src/core/types.js';

export function change(overrides: Partial<Change> = {}): Change {
  return {
    id: 'abc',
    state: 'proposed',
    createdAt: 1000,
    updatedAt: 1000,
    baseCommit: 'base',
    recommendations: [
      {
        resource: {
          address: 'module.api["eu"].aws_instance.web[0]',
          modulePath: ['api'],
          type: 'aws_instance',
          name: 'web',
          kind: 'ec2',
          id: 'i-1',
          region: 'eu-west-1',
          attributes: { instance_type: 'm5.xlarge', nested: [{ a: null }] },
        },
        changes: [{ attribute: 'instance_type', from: 'm5.xlarge', to: 'm5.large' }],
        monthlySavingUsd: 70.08,
        evidence: [
          { label: 'CPU, p99', observed: '20%', projected: '40%', limit: '80%' },
          { label: 'Days of data', observed: '14' },
        ],
        caveats: ['The instance restarts.'],
        guards: [
          { metric: 'cpu_percent', breachWhen: 'above', threshold: 80, sustainedPoints: 3, required: true },
          {
            metric: 'freeable_memory_bytes',
            breachWhen: 'below',
            threshold: 2 ** 30,
            sustainedPoints: 1,
            required: true,
          },
        ],
      },
    ],
    plan: {
      edits: [{ file: 'main.tf', start: 1, end: 2, replacement: 'x' }],
      trail: [{ file: 'main.tf', line: 3, description: 'module.api → var.instance_type' }],
      affected: ['module.api["eu"].aws_instance.web[0]'],
    },
    prNumber: null,
    mergeCommit: null,
    deployedAt: null,
    revertPrNumber: null,
    reason: null,
    ...overrides,
  };
}
