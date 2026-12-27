import { Inject, Injectable } from '@nestjs/common';
import { FORGE, type Forge } from '../core/ports.js';
import type { FileSet, ManagedResource } from '../core/types.js';
import { InventoryService } from './inventory.service.js';

/** What one scan or tick has already read. Commits are immutable, so their files are read once. */
export class RunReads {
  private readonly commits = new Map<string, Promise<FileSet>>();
  private inventory: Promise<ManagedResource[]> | null = null;

  constructor(
    private readonly readFiles: (commit: string) => Promise<FileSet>,
    private readonly loadResources: () => Promise<ManagedResource[]>,
  ) {}

  files(commit: string): Promise<FileSet> {
    const known = this.commits.get(commit);
    if (known) return known;
    const reading = this.readFiles(commit);
    this.commits.set(commit, reading);
    // A failed read must not be remembered, or one hiccup would fail every other change in this run.
    reading.catch(() => this.commits.delete(commit));
    return reading;
  }

  resources(): Promise<ManagedResource[]> {
    if (this.inventory) return this.inventory;
    const reading = this.loadResources();
    this.inventory = reading;
    reading.catch(() => {
      this.inventory = null;
    });
    return reading;
  }
}

@Injectable()
export class RunReadsFactory {
  constructor(
    @Inject(FORGE) private readonly forge: Forge,
    @Inject(InventoryService) private readonly inventory: InventoryService,
  ) {}

  create(): RunReads {
    return new RunReads(
      (commit) => this.forge.readFiles(commit),
      () => this.inventory.load(),
    );
  }
}
