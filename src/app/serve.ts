import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { ServiceSettings } from '../configuration/config.js';
import { configureHttp, HTTP_OPTIONS } from '../http/configure-http.js';
import { AppModule } from './app.module.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export async function serve(settings: ServiceSettings, cwd: string): Promise<NestExpressApplication> {
  const { config, apiToken } = settings;
  const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(settings, cwd), {
    ...HTTP_OPTIONS,
    abortOnError: false,
  });
  app.disable('x-powered-by');
  configureHttp(app);
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);

  const logger = new Logger('Terratrim');
  logger.log(`Listening on ${await app.getUrl()}`);
  if (config.dryRun) logger.log('Dry run: no pull requests will be opened until dryRun is false');
  if (apiToken === null && !LOOPBACK.has(config.host)) {
    logger.warn(`There is no login: anyone who can reach ${config.host} can read the findings`);
  }
  return app;
}
