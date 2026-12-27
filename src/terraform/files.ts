/**
 * Files that can affect a Terraform configuration. Some of them (`*.tf.json`, `*.tfvars.json`, `*.tofu`) are never
 * edited or parsed, but the tracer must see that they exist, because they can override what it reads elsewhere.
 */
export function isTerraformPath(path: string): boolean {
  return /\.(tf|tofu|tfvars)(\.json)?$/.test(path) && !path.split('/').includes('.terraform');
}
