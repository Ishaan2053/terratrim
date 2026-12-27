import { describe, expect, it } from 'vitest';
import { type CatalogFile, compareCatalogs } from '../../scripts/compare-catalog.js';

const spec = { vcpu: 2, memoryGiB: 8 };
const catalog = (ec2: Record<string, number>, over: Partial<CatalogFile> = {}): CatalogFile => ({
  publishedAt: '2026-01-01T00:00:00Z',
  ec2: Object.fromEntries(Object.keys(ec2).map((type) => [type, spec])),
  rds: {},
  prices: { 'us-east-1': { ec2 } },
  ...over,
});

describe('compareCatalogs', () => {
  it('says so when only the date changed', () => {
    const prices = { 'm6i.large': 0.096 };
    const text = compareCatalogs(catalog(prices), catalog(prices, { publishedAt: '2026-01-08T00:00:00Z' }));
    expect(text).toContain('Published 2026-01-08T00:00:00Z, before 2026-01-01T00:00:00Z');
    expect(text).toContain('No price or size changed');
    expect(text).not.toContain('##');
  });

  it('lists changed, removed and new prices, the largest move first', () => {
    const text = compareCatalogs(
      catalog({ 'm6i.large': 0.1, 'c6i.large': 0.1, 'm1.small': 0.04 }),
      catalog({ 'm6i.large': 0.11, 'c6i.large': 0.05, 'm9i.large': 0.2 }),
    );
    expect(text).toContain('## Changed prices (2)');
    expect(text.indexOf('- us-east-1 ec2 c6i.large: 0.1 to 0.05 (-50.0%)')).toBeGreaterThan(0);
    expect(text.indexOf('- us-east-1 ec2 m6i.large: 0.1 to 0.11 (+10.0%)')).toBeGreaterThan(text.indexOf('c6i.large'));
    expect(text).toContain('## Removed prices (1)\n\n- us-east-1 ec2 m1.small');
    expect(text).toContain('## New prices (1)\n\n- us-east-1 ec2 m9i.large');
  });

  it('reports a type whose size figures changed', () => {
    const prices = { 'm6i.large': 0.1 };
    const text = compareCatalogs(
      catalog(prices),
      catalog(prices, { ec2: { 'm6i.large': { ...spec, memoryGiB: 16 } } }),
    );
    expect(text).toContain('## Changed sizes (1)');
    expect(text).toContain('"memoryGiB":8} to {"vcpu":2,"memoryGiB":16}');
  });

  it('keeps a long list within what an issue can hold', () => {
    const many = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`x${i}.large`, 0.1]));
    const text = compareCatalogs(catalog({}), catalog(many));
    expect(text).toContain('## New prices (5000)');
    expect(text).toContain('- and 4950 more');
    expect(text.length).toBeLessThan(65_536);
  });
});
