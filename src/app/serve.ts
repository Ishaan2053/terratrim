import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { loadConfig, loadCredentials } from './config.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export async function serve(env: NodeJS.ProcessEnv, cwd: string): Promise<NestExpressApplication> {
  const config = loadConfig(env, cwd);
  const missing = [
    ...(config.repo ? [] : ['  - repo (TERRATRIM_REPO): the GitHub repository, as owner/name']),
    ...(config.state.length > 0 ? [] : ['  - state (TERRATRIM_STATE): Terraform state files or s3:// locations']),
  ];
  if (missing.length > 0) throw new Error(`Missing configuration\n${missing.join('\n')}`);
  const credentials = loadCredentials(env, cwd);

  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(config, credentials), {
    abortOnError: false,
  });
  app.disable('x-powered-by');
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);

  const logger = new Logger('Terratrim');
  logger.log(`Listening on ${await app.getUrl()}`);
  if (config.dryRun) logger.log('Dry run: no pull requests will be opened until dryRun is false');
  if (!LOOPBACK.has(config.host)) {
    logger.warn(`There is no login: anyone who can reach ${config.host} can read the findings`);
  }
  return app;
}
