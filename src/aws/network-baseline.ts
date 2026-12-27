/**
 * Bandwidth in Gbps that sizes sold as "up to" keep once their burst credits are spent. The price list, which the catalog is
 * built from, does not have it. Sizes with a fixed bandwidth are not listed, and neither are families without a figure, such as m4,
 * or those that no rule suggests: burstable, flex, local-disk and accelerated ones.
 *
 * Read on 28 December 2026 from the network tables of
 * https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html, co.html, mo.html and pg.html
 */
const BASELINES: readonly { families: string; sizes: Readonly<Record<string, number>> }[] = [
  { families: 'a1', sizes: { medium: 0.5, large: 0.75, xlarge: 1.25, '2xlarge': 2.5, '4xlarge': 5 } },
  { families: 'c5 c5a m5 r4 r5 r5b', sizes: { large: 0.75, xlarge: 1.25, '2xlarge': 2.5, '4xlarge': 5 } },
  { families: 'c5n', sizes: { large: 3, xlarge: 5, '2xlarge': 10, '4xlarge': 15 } },
  {
    families: 'c6a c6i c7i m6a m6i m7i r6a r6i r7i r7iz',
    sizes: { large: 0.781, xlarge: 1.562, '2xlarge': 3.125, '4xlarge': 6.25 },
  },
  { families: 'c6g m6g r6g', sizes: { medium: 0.5, large: 0.75, xlarge: 1.25, '2xlarge': 2.5, '4xlarge': 5 } },
  { families: 'c6gn', sizes: { medium: 1.6, large: 3, xlarge: 6.3, '2xlarge': 12.5 } },
  { families: 'c6in c8in m6in m8in r6in r8in', sizes: { large: 3.125, xlarge: 6.25, '2xlarge': 12.5, '4xlarge': 25 } },
  { families: 'c7a m7a r7a', sizes: { medium: 0.39, large: 0.781, xlarge: 1.562, '2xlarge': 3.125, '4xlarge': 6.25 } },
  { families: 'c7g m7g r7g', sizes: { medium: 0.52, large: 0.937, xlarge: 1.876, '2xlarge': 3.75, '4xlarge': 7.5 } },
  { families: 'c7gn c8gn m8gn r8gn', sizes: { medium: 3.125, large: 6.25, xlarge: 12.5, '2xlarge': 25 } },
  {
    families: 'c8a c8g m8a m8g r8a r8g x8g',
    sizes: { medium: 0.52, large: 0.937, xlarge: 1.875, '2xlarge': 3.75, '4xlarge': 7.5 },
  },
  { families: 'c8gb m8gb r8gb', sizes: { medium: 2.083, large: 4.166, xlarge: 8.333, '2xlarge': 16.666 } },
  { families: 'c8i m8i r8i x8i', sizes: { large: 0.937, xlarge: 1.875, '2xlarge': 3.75, '4xlarge': 7.5 } },
  { families: 'c8ib m8ib r8ib', sizes: { large: 2.083, xlarge: 4.166, '2xlarge': 8.333, '4xlarge': 16.666 } },
  { families: 'c9g m9g r9g x9g', sizes: { medium: 0.55, large: 1, xlarge: 2.1, '2xlarge': 4.25, '4xlarge': 8.5 } },
  { families: 'm5a r5a', sizes: { large: 0.75, xlarge: 1.25, '2xlarge': 2.5, '4xlarge': 5, '8xlarge': 7.5 } },
  { families: 'm5n r5n', sizes: { large: 2.1, xlarge: 4.1, '2xlarge': 8.125, '4xlarge': 16.25 } },
  { families: 'm5zn', sizes: { large: 3, xlarge: 5, '2xlarge': 10, '3xlarge': 15 } },
  { families: 'm8azn', sizes: { medium: 2.08, large: 4.17, xlarge: 8.33, '3xlarge': 25 } },
  { families: 'x2iezn', sizes: { '2xlarge': 12.5, '4xlarge': 15 } },
];

const BY_TYPE = new Map<string, number>(
  BASELINES.flatMap(({ families, sizes }) =>
    families
      .split(' ')
      .flatMap((family) => Object.entries(sizes).map(([size, gbps]) => [`${family}.${size}`, gbps] as const)),
  ),
);

export function networkBaseline(type: string): number | null {
  return BY_TYPE.get(type) ?? null;
}
