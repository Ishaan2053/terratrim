# Rules

What Terratrim looks for, the limits it applies, and why it leaves a resource alone. The code is in `src/analysis/rules`.

| Rule | Applies to | Change |
|---|---|---|
| [EC2 right-sizing](#ec2-right-sizing) | `aws_instance` | one size down in the same family |
| [EC2 newer generation](#ec2-newer-generation) | `aws_instance` | same size in a newer, cheaper family |
| [RDS right-sizing](#rds-right-sizing) | `aws_db_instance` | one class down in the same family |
| [gp2 to gp3](#gp2-to-gp3) | `aws_ebs_volume`, root volume of `aws_instance` | volume type, IOPS and throughput |
| [gp3 provisioning](#gp3-provisioning) | the same volumes, already gp3 | less IOPS and throughput |

## When several rules match

A resource gets one change at a time, so that a regression has one cause.

1. Every rule for the kind is asked. The largest monthly saving wins.
2. On a tie the lowest `order` in `@CostRuleFor` wins. Two rules of one kind with the same order stop the process at start-up.
3. If every rule refuses, the refusal of the lowest order is reported. A rule for another volume type does not count.
4. While a change to a resource is unfinished, scans skip that resource. The other saving is found by a later scan.

An instance and its root volume are two resources, as they are to AWS. Each can have its own change at the same time.

## Data every rule needs

| Check | Limit |
|---|---|
| History | at least 14 days on the current size, see below |
| Coverage of each metric it reads | at least 90% of the periods |
| Price | known for the region, before and after, and lower after. Outposts, Local Zones and Wavelength Zones are refused |

"p99" ignores the busiest 1% of periods. "Peak" is the single worst period. A guard is a limit watched after deployment. It trips
after 3 datapoints in a row.

### Which data belongs to the current size

A percentage measured on a larger size says little about the current one, so older data is left out:

- Terratrim knows when its own changes were deployed. After a revert, or a resize by someone else, it counts from the end of that change.
- **RDS**: the event log of the database shows class changes. It goes back 14 days. Metrics from before a database was created under
  the same name do not count either.
- **EC2**: a resize needs a stop and a start. If the instance was not started again during the lookback, all data counts. A reboot is
  not a start. If it was, the `InstanceType` dimension of the CloudWatch agent's metrics shows whether the type changed. The
  agent's wizard adds it if you say yes to EC2 dimensions. Without it, AWS gives no way to tell a resize from a restart, and only data since the start counts.
- **EBS**: IOPS and throughput are not shares of the size, but the old limit may have held them down. Someone who has just raised the
  IOPS would otherwise be told that the old ones are enough. So data from before the last modification of the volume, of any kind, supports no
  change, and a high peak in it can still prevent one. AWS reports only the last modification. [17] It does not say for how long it keeps it.
  A limit set by the instance is not noticed: after a move to an instance with more EBS bandwidth, older peaks may be too low.

Where nobody can say which size older data belongs to, as with RDS events from more than 14 days ago, it never supports a change, but a
busy period in it can still prevent one, even if most of that data is missing.

### The watch

A change is `verified` when every required metric stayed within its guard for the whole watch period, with 95% of its datapoints.
A gap of more than an hour starts the watch period again, because nobody knows how the resource was meanwhile. If no full period fits before the
deadline, the change ends as `inconclusive`.

A resource tagged `terratrim:ignore = "true"` is left alone. For a root volume the tag can be on the volume or on its instance.

## EC2 right-sizing

`Ec2RightsizingRule`, order 0. The next size down keeps the ratio of memory to vCPU where the family allows it.

| Measure | Limit on the smaller size | Guard |
|---|---|---|
| CPU | p99 70%, peak 90% | 1.1 times the projected peak, between 50% and 95% |
| Memory | p99 80%, peak 90% | the same |
| Network | peak 70% of the advertised bandwidth; busiest hour 70% of the baseline | 95% of the advertised bandwidth, not required |
| Status checks | not failing already | any failure |

A size with "up to" some bandwidth only bursts to it, for 5 to 60 minutes, and then falls back to its baseline. The baselines are in
`src/aws/network-baseline.ts`. [3] [4] [5] [12] Where AWS publishes none, the busiest hour may not average more than 0.25 Gbps. Incoming and
outgoing traffic are added up, although AWS limits each on its own, so this errs on the safe side. The watch cannot see throttling:
traffic held at the baseline looks like less traffic.

One limit is not checked: below 32 vCPUs, traffic through an internet gateway is held to 5 Gbps, whatever the size advertises. [13] The
metrics do not say where traffic goes.

Without a memory metric this rule refuses, because CPU alone cannot justify less memory. That includes Windows: its counter
"% Committed Bytes In Use" is a share of RAM and page file together, so it does not show how much RAM is needed. Burstable, flex, local-disk, metal,
accelerated, Spot and dedicated instances are refused too.

## EC2 newer generation

`Ec2GenerationRule`, order 1. The size, vCPU count and memory stay the same.

| From | To | Saving in the shipped catalog |
|---|---|---|
| `m5` | `m6a` | 10%, in ap-south-1 45% |
| `c5` | `c6a` | 10%, in eu-west-1 14.5%, in ap-south-1 45% |
| `r5` | `r6a` | 10%, in ap-south-1 45% |

CPU, network and status checks have the same limits and guards as for right-sizing, because the processor is a different one. The
network baseline is only checked if it gets lower. No memory metric is
needed. A size that the newer family does not have, such as `c5.9xlarge`, is refused.

**Why these pairs are safe to suggest**

- Both sides are x86-64. AWS requires the same architecture when the type changes. [1]
- Both sides are Nitro. Nitro needs ENA and NVMe drivers in the image [1], and an instance that runs on `m5` has them. [2]
- At every shared size, the newer family has at least the same baseline network and EBS bandwidth, network interfaces and
  volume limit. [3] [4] [5] One figure is lower: baseline EBS IOPS of `c6a.large` (3600, `c5.large` has 4000).
  The pull request says so.

**What the pull request warns about**

- The processor is AMD instead of Intel. There is no AVX-512, and software tuned or licensed for Intel needs a test. This is
  general knowledge about these processors; we found no AWS page to cite for it.
- Reserved Instances and EC2 Instance Savings Plans belong to one family. [6] With one of those the bill can go up.
- `m6a`, `c6a` and `r6a` are Nitro v4. AWS recommends ENA Linux driver 2.2.9g or a recent kernel for them. On Windows, ENA
  drivers up to 2.2.0 are not supported. [2]
- A type may be missing in an Availability Zone. The AWS provider stops the instance before it changes the type.

**Left out**

| Move | Reason |
|---|---|
| `m4` to `m5`, `c4` to `c5`, `r4` to `r5` | Xen to Nitro. An image without ENA and NVMe drivers would not come back, and Terratrim cannot see inside it. |
| `m5` to `m6i`, `r5` to `r6i` | Same price in every region of the catalog. |
| `c5` to `c6i` | Same price, or 5% less in eu-west-1, where `c6a` is cheaper still. |
| `m5` to `m7i`, `c5` to `c7i`, `r5` to `r7i` | 5% more expensive. The exception is `c7i` in eu-west-1, 0.2% cheaper. |
| `m5` to `m7i-flex`, `c5` to `c7i-flex` | Below 0.5%, except `c7i-flex` in eu-west-1 (5%), where `c6a` is cheaper. Not worth a restart. |
| `m5a`, `c5a`, `r5a` to `m6a`, `c6a`, `r6a` | From slightly dearer to at most 5% cheaper, mostly below 1%. |
| `db.m5` to `db.m6i`, `db.r5` to `db.r6i`, `db.r4` to `db.r5` | Same price, apart from rounding. |
| `db.m4` to `db.m5` or `db.m6i` | About 2%, and the newer class may need a newer engine version. |
| x86 to Graviton | Never. The architecture differs, so the image and the software would have to change. |

## RDS right-sizing

`RdsRightsizingRule`. Engines: `mysql`, `postgres`, `mariadb`.

| Measure | Limit on the smaller class | Guard |
|---|---|---|
| CPU | p99 70%, peak 90% | 1.1 times the projected peak, between 50% and 95% |
| Freeable memory | the lowest value covers what is removed, plus 10% of the new size | half of what is projected to be left, at most that 10% |
| Connections | peak 80% of the default `max_connections` | 95% of the default, only with a default parameter group, not required |
| Read and write latency | | twice the usual level, at least 10 ms |

The default `max_connections` follows the formulas of [7], with 90% of the memory counted as usable.

## gp2 to gp3

`Gp3MigrationRule`. Baseline gp3 has 3000 IOPS and 125 MiB/s. [8]

| Setting | Value |
|---|---|
| IOPS and throughput | the observed peak plus 20%, but no more headroom than gp2 itself could deliver |
| IOPS | at least 3000 and at least 4 per MiB/s |
| In the source | both are always written, even at the baseline |
| Guards | the higher of the observed peak and 95% of what is provisioned, where gp2 could have done more; elsewhere only that data keeps arriving |

Peaks are those of the busiest minute (`VolumeAvgIOPS` and `VolumeAvgThroughput`), and the guards watch the same metrics. [11] AWS
publishes them for volumes on Nitro instances. For other volumes there are only averages over each period. The rule then provisions at least
the IOPS gp2 had, and the pull request says that short throttling of throughput would go unnoticed.

It is refused when the extra IOPS and throughput cost more than the lower storage price saves, and on Outposts.

Without a throughput in the source, AWS may provision that of the gp2 volume, up to 250 MiB/s, and bill what exceeds 125. The user guide says
so [14], but the API reference gives 125 as the default [10]. Writing it makes the difference irrelevant.
So a volume that takes its type from a variable or a map must also set `iops` and `throughput` from there. They can be `null`. Otherwise
there is no safe place to add them, and the volume is refused. With a map:

```hcl
locals {
  volumes = { logs = { type = "gp2", iops = null, throughput = null } }
}

resource "aws_ebs_volume" "data" {
  for_each   = local.volumes
  type       = each.value.type
  iops       = each.value.iops
  throughput = each.value.throughput
  # ...
}
```

### Root volumes

The root volume of an `aws_instance` is reported as `aws_instance.web.root_block_device[0]`. The edit goes into the block. Changes
are listed as `type`, which is `volume_type` in the block.

- The AWS provider changes the type, IOPS and throughput of a root volume in place, without replacing the instance. [9]
- It sends only what differs from state. If the volume needs more than 3000 IOPS and state already holds that number, AWS would
  not be told and would pick 3000. [10] Terratrim refuses.
- There must be exactly one plain `root_block_device` block that sets `volume_type`. No block, no `volume_type`, a `dynamic` block
  or a block on one line is refused.
- The other tracing rules hold as well: shared values, `ignore_changes`, drift and readers of the block. If any instance of the
  resource has no known root volume in state, all are refused.

### `ebs_block_device` is left out

In the provider's schema every setting of `ebs_block_device`, the volume type included, forces a new resource. [9] The one-line
edit would destroy and recreate the instance. Use `aws_ebs_volume` with `aws_volume_attachment` for data volumes; those are covered.

## gp3 provisioning

`Gp3ProvisioningRule`, order 1. A gp3 volume pays for what is provisioned above 3000 IOPS and 125 MiB/s [8], used or not. This rule lowers
what the load does not need.

| Setting | Value |
|---|---|
| IOPS and throughput | the observed peak plus 20%, never more than now, never below 3000 and 125 |
| IOPS | at least 4 per MiB/s |
| Guards | 95% of each lowered figure; for a figure that stays, only that data keeps arriving |

- AWS lowers the performance of a volume in place, without detaching it. [15] A volume can be modified four times in 24 hours, and only
  after the last modification has completed. [14] A revert may have to wait for that.
- The figures of the busiest minute are required. For gp2 the rule above can do without them by keeping the IOPS. Here nothing would be left to
  lower, and the watch could not see throttling. Volumes on instances that are not Nitro are therefore refused.
- Every figure that is lowered must be set in the source and traceable, or neither is changed. One that is absent there is not added:
  a new volume would get the baseline, so a higher figure in state came from somewhere else.
- Root volumes are included. One case is refused: the IOPS could go down, but more than 125 MiB/s have to stay. The provider then sends
  only the IOPS. [9] AWS documents that the throughput is kept [10], but the provider's code for `aws_ebs_volume` says that it is not. [16]
- After such a change was closed or reverted, that attribute of the volume is not lowered again, whatever the figure would be. The
  pull request says so.

## Refusal codes

| Code | Meaning |
|---|---|
| `already-right-sized` | Nothing smaller, newer or cheaper that fits the observed load. Also used for the opt-out tag. |
| `insufficient-data` | Less than 14 days that certainly belong to the current size and performance, or a metric is missing or covers less than 90%. |
| `evaluation-failed` | Reading or judging the resource failed. Says nothing about the resource. The cause is in the log. |
| `missing-memory-metric` | EC2 without a memory metric from the CloudWatch agent for Linux. |
| `burstable` | A `t` or `-flex` type. AWS guarantees only part of its CPU all the time. |
| `autoscaled` | An Auto Scaling group manages the instance. |
| `local-storage` | The type has local disks, which a resize would change. |
| `unsupported-engine` | An RDS engine other than MySQL, PostgreSQL and MariaDB. |
| `unknown-type` | The type, volume size or gp3 performance is missing from state, or the type is not in the catalog. |
| `no-saving` | No price, not billed at the list price, not cheaper, or below `minMonthlySavingUsd`. |
| `untraceable-expression` | The value comes from something Terratrim does not follow, or there is no safe place to add one. |
| `remote-module` | The resource is in a module without a local source. |
| `ignored-by-lifecycle` | `ignore_changes` covers the attribute. |
| `drift` | Source and state disagree. |
| `shared-source` | The same value feeds something that should not change, or something Terratrim does not track. |
| `parse-error` | A Terraform file could not be parsed. |

## Limits

- If the largest saving was closed or reverted by a person, scans keep choosing it and leave it out. The smaller saving of another
  rule is not offered instead.
- Two resources that share a value must get the same change. If one is idle and the other busy, their largest savings can differ
  and both are refused, even if one rule would suit both.
- Prices are the ones in `data/catalog.json`, for Linux on demand.

## Sources

Read on 28 December 2026.

1. [Compatibility for changing the instance type](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/resize-limitations.html)
2. [Instances built on the Nitro System](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-nitro-instances.html)
3. [General purpose specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html)
4. [Compute optimized specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/co.html)
5. [Memory optimized specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/mo.html)
6. [Savings Plans](https://aws.amazon.com/savingsplans/compute-pricing/) and
   [Reserved Instances](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/apply_ri.html)
7. [RDS quotas](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/CHAP_Limits.html)
8. [General Purpose SSD volumes](https://docs.aws.amazon.com/ebs/latest/userguide/general-purpose.html)
9. [AWS provider, `ec2_instance.go`](https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ec2_instance.go)
10. [ModifyVolume](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_ModifyVolume.html)
11. [CloudWatch metrics for EBS](https://docs.aws.amazon.com/ebs/latest/userguide/using_cloudwatch_ebs.html)
12. [Previous generation specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/pg.html)
13. [Instance network bandwidth](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-instance-network-bandwidth.html)
14. [Modifying a volume](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-modify-volume.html)
15. [Request EBS volume modifications](https://docs.aws.amazon.com/ebs/latest/userguide/requesting-ebs-volume-modifications.html)
16. [AWS provider, `ebs_volume.go`](https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ebs_volume.go)
17. [DescribeVolumesModifications](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_DescribeVolumesModifications.html)
