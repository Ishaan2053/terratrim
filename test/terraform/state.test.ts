import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseState } from '../../src/terraform/state.js';

const doc = (...resources: unknown[]) => ({ version: 4, terraform_version: '1.9.0', resources });
const ec2 = (attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  mode: 'managed',
  type: 'aws_instance',
  name: 'web',
  instances: [{ attributes: { id: 'i-1', instance_type: 'm5.large', ...attributes } }],
  ...extra,
});
const parse = (...resources: unknown[]) => parseState(doc(...resources), 'eu-west-1');

describe('parseState', () => {
  it('reads the three managed types and skips data sources and other resources', () => {
    const found = parse(
      ec2({}),
      ec2({}, { mode: 'data' }),
      { mode: 'managed', type: 'aws_s3_bucket', name: 'b', instances: 'not even a list' },
      { mode: 'managed', type: 'aws_ebs_volume', name: 'd', instances: [{ attributes: { id: 'vol-1', type: 'gp2' } }] },
      {
        mode: 'managed',
        type: 'aws_db_instance',
        name: 'db',
        instances: [{ attributes: { id: 'db-ABCDEF', identifier: 'orders', instance_class: 'db.m5.large' } }],
      },
    );
    expect(found.map((r) => [r.address, r.kind, r.id])).toEqual([
      ['aws_instance.web', 'ec2', 'i-1'],
      ['aws_ebs_volume.d', 'ebs', 'vol-1'],
      ['aws_db_instance.db', 'rds', 'orders'],
    ]);
  });

  it('separates module names from instance keys, whatever the keys contain', () => {
    const module = 'module.a["x.y"].module.b[0].module.c["q\\"].module.z[\\"1"]';
    const [found] = parse(ec2({}, { module }));
    expect(found?.modulePath).toEqual(['a', 'b', 'c']);
    expect(found?.address).toBe(`${module}.aws_instance.web`);
    expect(() => parse(ec2({}, { module: 'module.a.oops' }))).toThrow(/module address/);
  });

  it('writes index keys the way Terraform does', () => {
    const instances = [0, 'a.b', `say "hi" \${x}`].map((index_key, i) => ({ index_key, attributes: { id: `i-${i}` } }));
    expect(parse(ec2({}, { instances })).map((r) => r.address)).toEqual([
      'aws_instance.web[0]',
      'aws_instance.web["a.b"]',
      'aws_instance.web["say \\"hi\\" $${x}"]',
    ]);
  });

  it.each([
    [{ region: 'ap-south-1', arn: 'arn:aws:ec2:us-east-1:1:instance/i-1' }, 'ap-south-1'],
    [{ arn: 'arn:aws-us-gov:ec2:us-gov-west-1:1:instance/i-1', availability_zone: 'us-east-1a' }, 'us-gov-west-1'],
    [{ availability_zone: 'ap-southeast-2b' }, 'ap-southeast-2'],
    [{ availability_zone: 'us-west-2-lax-1a' }, 'us-west-2'],
    [{ availability_zone: 'us-east-1-wl1-bos-wlz-1' }, 'us-east-1'],
    [{ availability_zone: 'us-gov-east-1a' }, 'us-gov-east-1'],
    [{ arn: '', availability_zone: null }, 'eu-west-1'],
  ])('finds the region in %j', (attributes, region) => {
    expect(parse(ec2(attributes))[0]?.region).toBe(region);
  });

  it('never exposes secrets', () => {
    const found = parse(ec2({ user_data: 'SECRET' }), {
      mode: 'managed',
      type: 'aws_db_instance',
      name: 'db',
      instances: [
        {
          attributes: { id: 'x', password: 'SECRET', username: 'SECRET', engine: 'postgres', tags: { k: 'SECRET' } },
          sensitive_attributes: [[{ type: 'get_attr', value: 'tags' }]],
        },
      ],
    });
    expect(found).toHaveLength(2);
    expect(found[1]?.attributes).toEqual({ engine: 'postgres' });
    expect(JSON.stringify(found)).not.toContain('SECRET');
  });

  it('keeps every attribute the rules read', () => {
    const dir = new URL('../../src/analysis/rules/', import.meta.url);
    const rules = readdirSync(dir)
      .map((file) => readFileSync(new URL(file, dir), 'utf8'))
      .join();
    const read = [...rules.matchAll(/(?:text\(resource, |attributes\[)'(\w+)'/g)].map((m) => m[1]!);
    expect(read.length).toBeGreaterThan(8);
    const attributes = { id: 'x', ...Object.fromEntries(read.map((name) => [name, 'v'])) };
    const types = ['aws_instance', 'aws_db_instance', 'aws_ebs_volume'];
    const kept = parse(...types.map((type) => ({ mode: 'managed', type, name: 'a', instances: [{ attributes }] })));
    const known = new Set(kept.flatMap((r) => Object.keys(r.attributes)));
    expect(read.filter((name) => !known.has(name))).toEqual([]);
  });

  it('skips deposed objects, which share an address with their replacement', () => {
    const instances = [{ deposed: 'ab12cd34', attributes: { id: 'i-old' } }, { attributes: { id: 'i-new' } }];
    expect(parse(ec2({}, { instances })).map((r) => r.id)).toEqual(['i-new']);
  });

  it('accepts an empty state and explains the ones it cannot read', () => {
    expect(parseState({ version: 4 }, 'x')).toEqual([]);
    expect(() => parseState({ version: 3, modules: [] }, 'x')).toThrow(/version 3.*version 4/);
    expect(() => parseState('<html>', 'x')).toThrow(/Not a Terraform state/);
    expect(() => parse(ec2({}, { instances: [{ attributes: 'SECRET' }] }))).toThrow(/^(?!.*SECRET).*aws_instance\.web/);
  });
});
