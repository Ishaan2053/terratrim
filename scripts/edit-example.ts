/**
 * Applies the edits that Terratrim plans for examples/shop to a copy of it, so that Terraform can judge the result.
 * Usage: npm run build && node scripts/edit-example.ts <copy>
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { NestFactory } from '@nestjs/core';

// Node cannot run src itself: it strips types, but decorators and parameter properties have to be compiled.
const built = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href);
const { SHOP_DIR, SimWorld }: typeof import('../src/sim/world.js') = await built('sim/world.js');
const { DemoLog, DemoModule }: typeof import('../src/sim/demo.module.js') = await built('sim/demo.module.js');
const { ScanService }: typeof import('../src/changes/scan.service.js') = await built('changes/scan.service.js');
const { ChangeWorkflow }: typeof import('../src/changes/change-workflow.js') =
  await built('changes/change-workflow.js');
const { readTerraformDir }: typeof import('../src/local/forge.js') = await built('local/forge.js');

const [target] = process.argv.slice(2);
if (target === undefined) throw new Error('Usage: node scripts/edit-example.ts <copy of examples/shop>');
const dir = resolve(target);
if (relative(SHOP_DIR, dir) === '') throw new Error('This changes files. Give it a copy of examples/shop');

const before = await readTerraformDir(dir);
const world = new SimWorld({
  files: before,
  state: JSON.parse(await readFile(join(dir, 'terraform.tfstate'), 'utf8')),
});
const app = await NestFactory.createApplicationContext(DemoModule.forRoot(world), {
  logger: false,
  abortOnError: false,
});
try {
  await app.get(ScanService).scan();
  await app.get(ChangeWorkflow).advance();
  // Throws if anything failed on the way.
  app.get(DemoLog).take();
} finally {
  await app.close();
}

const { pulls } = world.repo;
if (pulls.length === 0) throw new Error('Nothing was planned, so there is nothing to check');
for (const { number, request } of pulls) {
  world.repo.merge(number);
  console.log(`#${number} ${request.title}`);
}
for (const [path, content] of world.repo.files) {
  if (content === before.get(path)) continue;
  await writeFile(join(dir, path), content);
  console.log(`  changed ${path}`);
}
