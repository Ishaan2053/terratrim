import type { ManagedResource } from '../core/types.js';

/**
 * The root volume of an `aws_instance` is a volume of its own to AWS, but a nested block to Terraform. We describe it as a
 * resource of kind `ebs` with the attribute names of `aws_ebs_volume`, and translate only where source or state is read.
 *
 * `ebs_block_device` has no such description on purpose: the provider replaces the whole instance when one changes.
 * https://github.com/hashicorp/terraform-provider-aws/blob/main/internal/service/ec2/ec2_instance.go
 */
export const ROOT_BLOCK = 'root_block_device';

const BLOCK_NAMES: Record<string, string> = { type: 'volume_type', size: 'volume_size' };

/** The nested block that holds the resource's attributes, or null if they are in the resource block itself. */
export function nestedBlock({ type, kind }: Pick<ManagedResource, 'type' | 'kind'>): string | null {
  return type === 'aws_instance' && kind === 'ebs' ? ROOT_BLOCK : null;
}

/** What Terraform calls an attribute at the place where it is written. */
export function sourceName(resource: Pick<ManagedResource, 'type' | 'kind'>, attribute: string): string {
  return nestedBlock(resource) === null ? attribute : (BLOCK_NAMES[attribute] ?? attribute);
}
