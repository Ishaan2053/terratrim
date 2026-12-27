import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, type OpenAPIObject, type SchemaObject, SwaggerModule } from '@nestjs/swagger';
import { z } from 'zod';
import { problemSchema } from './problem.js';

/** What the pages of Swagger UI need: their own files, styles set by script, and embedded icons. */
const DOCS_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function createOpenApi(app: INestApplication, options: { secured: boolean }): OpenAPIObject {
  const builder = new DocumentBuilder()
    .setTitle('Terratrim')
    .setDescription('Findings, pull requests and watches of one repository. Errors are RFC 9457 problem documents.')
    .setVersion('1')
    .addGlobalResponse({
      status: 'default',
      description: 'A problem document',
      content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
    });
  if (options.secured) {
    builder
      .addBearerAuth({
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'opaque',
        description:
          'The value of TERRATRIM_API_TOKEN. For GET and HEAD, a browser may also send it as the password of Basic authentication, with any user name.',
      })
      .addSecurityRequirements('bearer');
  }
  const document = SwaggerModule.createDocument(app, builder.build(), {
    operationIdFactory: (controller, method) => `${controller.replace(/Controller$/, '')}_${method}`,
  });
  // No route returns a problem, so nothing else would bring its schema in.
  const problem = z.toJSONSchema(problemSchema, { target: 'openapi-3.0' }) as SchemaObject;
  document.components = {
    ...document.components,
    schemas: { ...document.components?.schemas, Problem: problem },
  };
  return document;
}

/**
 * Swagger puts these routes beside those of Nest, where guards do not reach. They describe the interface and contain no
 * findings.
 */
export function serveDocs(app: INestApplication, options: { secured: boolean }): void {
  app.use(
    '/docs',
    (_request: unknown, response: { setHeader(name: string, value: string): void }, next: () => void) => {
      response.setHeader('Content-Security-Policy', DOCS_POLICY);
      next();
    },
  );
  SwaggerModule.setup('docs', app, () => createOpenApi(app, options), {
    jsonDocumentUrl: 'docs/openapi.json',
    raw: ['json'],
    customSiteTitle: 'Terratrim API',
  });
}
