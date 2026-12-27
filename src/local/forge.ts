import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Forge, PullRequest } from '../core/ports.js';
import type { FileSet } from '../core/types.js';
import { isTerraformPath } from '../terraform/files.js';

const SKIPPED = new Set(['.git', '.terraform', 'node_modules']);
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
      .update(JSON.stringify([...files]))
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
}

/** Every Terraform file below `dir`, by path relative to it. Symbolic links are not followed. */
export async function readTerraformDir(dir: string): Promise<FileSet> {
  const paths: string[] = [];
  const visit = async (relative: string): Promise<void> => {
    let entries: Awaited<ReturnType<typeof list>>;
    try {
      entries = await list(join(dir, relative));
    } catch (error) {
      throw new Error(`Cannot read directory ${join(dir, relative)}: ${codeOf(error)}`);
    }
    for (const entry of entries) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) await visit(path);
      } else if (entry.isFile() && isTerraformPath(path)) paths.push(path);
      if (paths.length > MAX_FILES) throw new Error(`${dir} has more than ${MAX_FILES} Terraform files`);
    }
  };
  await visit('');

  const files = new Map<string, string>();
  for (const path of paths.sort()) {
    const full = join(dir, path);
    if ((await stat(full)).size > MAX_FILE_BYTES) throw new Error(`${full} is larger than ${MAX_FILE_BYTES} bytes`);
    try {
      files.set(path, new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(full)));
    } catch (error) {
      throw new Error(error instanceof TypeError ? `${full} is not valid UTF-8` : `Cannot read ${full}`);
    }
  }
  return files;
}

function list(dir: string) {
  return readdir(dir, { withFileTypes: true });
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
}
