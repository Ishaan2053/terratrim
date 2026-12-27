import { Module } from '@nestjs/common';
import { CATALOG } from '../core/ports.js';
import { loadCatalog } from './catalog.js';

/** Sizes and list prices, shipped with the package. Apart from `AwsModule` because it needs no account. */
@Module({ providers: [{ provide: CATALOG, useFactory: () => loadCatalog() }], exports: [CATALOG] })
export class CatalogModule {}
