// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these are HCL templates
import { describe, expect, it } from 'vitest';
import { big, codes, run, web } from './planning.js';

const local = (value: string) => `locals {\n  x = ${value}\n}\n`;

describe('a resource read as a whole', () => {
  it.each([
    '{ for k, v in aws_instance.web : k => v }',
    '[for v in aws_instance.web : v]',
    '[for v in aws_instance.web : v.instance_type]',
    '[for v in aws_instance.web : v["id"]]',
    '[for v in aws_instance.web : v.id if v.instance_type != ""]',
    '[for v in aws_instance.web : [for w in [v] : w.id]]',
    'merge({}, { w = aws_instance.web })',
    'sha1(jsonencode(aws_instance.web))',
    'values(aws_instance.web)[*].instance_type',
    'values(aws_instance.web)',
    'element(aws_instance.web, 0)["instance_type"]',
    '{ w = aws_instance.web }',
    'aws_instance.web["instance_type"]',
  ])('refuses %s', (value) => {
    expect(codes(run(web(big) + local(value)))).toEqual(['shared-source']);
  });

  it.each([
    '[for i in aws_instance.web : i.id]',
    '{ for k, v in aws_instance.web : k => v.private_ip if v.ami != "" }',
    '{ for k, v in aws_instance.web : k => "x" }',
    'length(aws_instance.web)',
    'length( aws_instance.web ) > 0 ? "a" : "b"',
    'toset(keys(aws_instance.web))',
    'values(aws_instance.web)[*].id',
    'element(aws_instance.web, 0).id',
    'one(aws_instance.web[*]).id',
    'join(",", aws_instance.web[*].id)',
    '{ ids = join(",", [for i in aws_instance.web : i.id]), n = length(aws_instance.web) }',
    '"${aws_instance.web.id}:80"',
  ])('allows %s', (value) => {
    expect(run(web(big) + local(value)).refusals).toEqual([]);
  });
});

describe('a resource with several instances that is read as a whole', () => {
  const several = web(big, '  for_each = toset(["a", "c"])\n');
  const other = web('"c5.large"').replace('"web"', '"b"');
  const heredoc = (body: string) => `<<-EOT\n${body}\n  EOT`;
  const plan = (value: string) =>
    run(several + other + local(value), { change: ['aws_instance.web["a"]', 'aws_instance.web["c"]'] });

  it.each([
    '[for i in values(aws_instance.web) : i.id]',
    '[for s in [aws_instance.web["a"], aws_instance.b] : s.id]',
    '[for s in [aws_instance.web["a"], aws_instance.b,] : s.id]',
    '[for s in concat(aws_instance.web, aws_instance.b) : s.id]',
    '[for s in concat(values(aws_instance.web), [aws_instance.b]) : s.id]',
    '{ for k, s in merge(aws_instance.web, {}) : k => s.id if s.ami != "" }',
    '[\n    for s in [\n      aws_instance.web["a"], # the first\n      aws_instance.b\n    ] : s.id\n  ]',
    heredoc('%{ for name, i in aws_instance.web ~}\n${name} ${i.private_ip}\n%{ endfor ~}'),
    '"%{ for i in values(aws_instance.web) }${i.id}%{ endfor }"',
    'aws_instance.web["a"] == null ? "" : aws_instance.web["a"].id',
    'null != aws_instance.web["a"] ? aws_instance.web["a"].id : ""',
    'merge(aws_instance.web, {})["a"].id',
    'lookup(aws_instance.web, "a", null).id',
    'tolist(values(aws_instance.web))[0].id',
    'length(values(aws_instance.web))',
    '[aws_instance.web["a"], aws_instance.b][*].id',
    '[for s in [aws_instance.web.0, aws_instance.b] : s.id]',
    'aws_instance.web["a].instance_type"].id',
    'aws_instance.web.0.id',
    'aws_instance.web.*.id',
  ])('allows %s', (value) => {
    expect(plan(value).refusals).toEqual([]);
  });

  it.each([
    '[for i in values(aws_instance.web) : i]',
    '[for i in values(aws_instance.web) : i.instance_type]',
    '[for s in [aws_instance.web["a"], aws_instance.b] : s["instance_type"]]',
    // The loop variable holds every instance here, so `s.a` is one of them.
    '[for s in [aws_instance.web] : s.a.instance_type]',
    '[for s in [values(aws_instance.web)] : s.id]',
    '[for s in merge({ x = aws_instance.web }, {}) : s.id]',
    '[for v in aws_instance.web["a"] : v.id]',
    '[for s in sort(aws_instance.web) : s.id]',
    '[for s in local.all[aws_instance.web["a"]] : s.id]',
    heredoc('%{ for i in aws_instance.web ~}\n${i.instance_type}\n%{ endfor ~}'),
    heredoc('%{ for i in aws_instance.web ~}\n${jsonencode(i)}\n%{ endfor ~}'),
    'aws_instance.web["a"] == aws_instance.b',
    'aws_instance.web["a].b"].instance_type',
    'aws_instance.web[replace("a[", "[", "")].instance_type',
    'aws_instance.web["a"] /* .id */ .instance_type',
    'length(aws_instance.web["a"]["instance_type"])',
    'merge(aws_instance.web["a"], {})["instance_type"]',
    'merge(aws_instance.web["a"], {}).instance_type',
    'merge(aws_instance.web, {}).a.instance_type',
    'lookup(aws_instance.web, "a").instance_type',
    'lookup(aws_instance.web["a"], "instance_type")',
    'tolist(values(aws_instance.web))[0].instance_type',
    '"%{ if aws_instance.web["a"] == null }%{ else }${jsonencode(aws_instance.web)}%{ endif }"',
  ])('refuses %s', (value) => {
    expect(new Set(codes(plan(value)))).toEqual(new Set(['shared-source']));
  });

  it('does not claim to know that the size is read', () => {
    expect(plan('jsonencode(aws_instance.web)').refusals[0]?.detail).toMatch(
      /^aws_instance\.web is used as a whole at main\.tf:\d+, so its instance_type may be read there$/,
    );
    expect(plan('aws_instance.web["a"].instance_type').refusals[0]?.detail).toContain('instance_type is also read at');
  });
});

describe('conditions on the resource itself', () => {
  const postcondition = (condition: string) =>
    web(
      big,
      `  lifecycle {\n    postcondition {\n      condition = ${condition}\n      error_message = "no"\n    }\n  }\n`,
    );

  it.each([`self.instance_type == ${big}`, 'length(jsonencode(self)) > 0'])(
    'refuses a postcondition with %s',
    (condition) => {
      expect(codes(run(postcondition(condition)))).toEqual(['shared-source']);
    },
  );

  it('allows other uses of self', () => {
    expect(run(postcondition('self.private_ip != ""')).refusals).toEqual([]);
    const provisioner = '  provisioner "local-exec" {\n    command = "echo ${self.instance_type}"\n  }\n';
    expect(run(web(big, provisioner)).refusals).toEqual([]);
    const other = postcondition(`self.instance_type == ${big}`).replace('"web"', '"other"');
    expect(run(web(big) + other).refusals).toEqual([]);
  });
});
