import type { FileSet, UnreadFile } from '../core/types.js';

/** Copies of modules that Terraform and Terragrunt make. */
export const CACHES = ['.terraform', '.terragrunt-cache'];

/**
 * Files that can affect a Terraform configuration. Some of them (`*.tf.json`, `*.tfvars.json`, `*.tofu`) are never
 * edited or traced, but the tracer must see that they exist, because they can override what it reads elsewhere.
 * Terraform ignores hidden files such as macOS's `._main.tf`, but not hidden var files.
 */
export function isTerraformPath(path: string): boolean {
  if (path.split('/').some((name) => CACHES.includes(name))) return false;
  return /(\.tfvars|(^|\/)[^./][^/]*\.(tf|tofu))(\.json)?$/.test(path) || isWrapperPath(path);
}

/** Terragrunt and Terraform Stacks deploy modules from files of their own. Tests deploy nothing that lasts. */
export function isWrapperPath(path: string): boolean {
  return /(^|\/)[^./][^/]*\.hcl$/.test(path) && !/\.(tftest|tfmock|pkr)\.hcl$/.test(path);
}

/** The ones that configure a module, as opposed to setting variables. */
export function isModuleFile(path: string): boolean {
  return isTerraformPath(path) && !isWrapperPath(path) && !/\.tfvars(\.json)?$/.test(path);
}

/** Whether `path` is `dir` or lies below it. */
export function isWithin(path: string, dir: string): boolean {
  return dir === '.' || path === dir || path.startsWith(`${dir}/`);
}

/** A map that also says what is missing from it. Give it another `FileSet` as `details` to keep what that one knows. */
export function fileSet(
  content: Iterable<readonly [string, string]>,
  { unread, repository }: Pick<FileSet, 'unread' | 'repository'> = {},
): FileSet {
  return Object.assign(new Map(content), { ...(unread && { unread }), ...(repository && { repository }) });
}

export function symbolicLink(target: string | null): UnreadFile {
  return { reason: 'a symbolic link', target };
}

export function tooLarge(maxBytes: number): UnreadFile {
  return { reason: `larger than ${maxBytes} bytes` };
}

/** Keeps the byte order mark, so that offsets fit the file. */
export function decodeText(bytes: Uint8Array): string | UnreadFile {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { reason: 'not valid UTF-8', text: new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) };
  }
}
