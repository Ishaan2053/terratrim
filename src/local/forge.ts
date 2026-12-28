import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { Forge, PullRequest } from '../core/ports.js';
import type { FileSet, UnreadFile } from '../core/types.js';
import { codeOf } from '../core/values.js';
import { CACHES, decodeText, fileSet, isTerraformPath, symbolicLink, tooLarge } from '../terraform/files.js';

const SKIPPED = new Set(['.git', 'node_modules', ...CACHES]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 2_000;

/** Reads a directory as if it were a repository. It can never open a pull request. */
export class LocalForge implements Forge {
  readonly #dir: string;
  readonly #snapshots = new Map<string, FileSet>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** There is no commit to name, so the content names itself. Edits made during a scan cannot mix with it. */
  async headCommit(): Promise<string> {
    const files = await readTerraformDir(this.#dir);
    const id = createHash('sha256')
      .update(JSON.stringify([[...files], [...(files.unread ?? [])]]))
      .digest('hex')
      .slice(0, 40);
    this.#snapshots.set(id, files);
    return id;
  }

  async readFiles(commit: string): Promise<FileSet> {
    const files = this.#snapshots.get(commit);
    if (!files) throw new Error(`Unknown snapshot ${commit}`);
    return files;
  }

  ensurePullRequest(): Promise<PullRequest> {
    return Promise.reject(new Error('A local directory is read-only: no pull request can be opened'));
  }

  getPullRequest(): Promise<PullRequest> {
    return Promise.reject(new Error('A local directory has no pull requests'));
  }

  findPullRequest(): Promise<null> {
    return Promise.resolve(null);
  }
}

/** Every Terraform file below `dir`, by path relative to it. Symbolic links are reported and not followed. */
export async function readTerraformDir(dir: string): Promise<FileSet> {
  const paths: string[] = [];
  const unread = new Map<string, UnreadFile>();
  const visit = async (parent: string): Promise<void> => {
    let entries: Awaited<ReturnType<typeof list>>;
    try {
      entries = await list(join(dir, parent));
    } catch (error) {
      throw new Error(`Cannot read directory ${join(dir, parent)}: ${codeOf(error)}`);
    }
    for (const entry of entries) {
      if (SKIPPED.has(entry.name)) continue;
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) unread.set(path, symbolicLink(await linkTarget(dir, path)));
      else if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && isTerraformPath(path)) paths.push(path);
      if (paths.length > MAX_FILES) throw new Error(`${dir} has more than ${MAX_FILES} Terraform files`);
    }
  };
  await visit('');

  const files = new Map<string, string>();
  for (const path of paths.sort()) {
    const content = await readText(join(dir, path));
    if (typeof content === 'string') files.set(path, content);
    else unread.set(path, content);
  }
  return fileSet(files, { unread });
}

async function readText(path: string): Promise<string | UnreadFile> {
  try {
    if ((await stat(path)).size > MAX_FILE_BYTES) return tooLarge(MAX_FILE_BYTES);
    return decodeText(await readFile(path));
  } catch (error) {
    throw new Error(`Cannot read ${path}: ${codeOf(error)}`);
  }
}

/** Relative to `dir`, or null if the link is broken or leads out of it. */
async function linkTarget(dir: string, path: string): Promise<string | null> {
  try {
    const target = relative(await realpath(dir), await realpath(join(dir, path)));
    if (target === '..' || target.startsWith(`..${sep}`) || isAbsolute(target)) return null;
    return target.replaceAll(sep, '/') || '.';
  } catch {
    return null;
  }
}

function list(dir: string) {
  return readdir(dir, { withFileTypes: true });
}
