import type { NestApplicationOptions } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { AppModule } from './app.module';
import type { ServerConfig } from './config';
import type { EnvOverride } from './config.module';

/** Where the OpenAPI description and Swagger UI are served when API_DOCS_ENABLED is true. */
export const API_DOCS_PATH = 'docs';

/**
 * Options every instance of the application is created with. Nest's default parsers are off: the API
 * takes JSON only, and `configureApp` registers that parser with its size limit, so a form-encoded
 * body is not parsed (and fails validation) instead of reaching the DTOs as `qs` objects.
 */
export const APP_OPTIONS = { bodyParser: false } as const satisfies NestApplicationOptions;

/** Application settings shared by the entry point, the tests and the simulation's server binding. */
export function configureApp(app: NestExpressApplication): NestExpressApplication {
  const config = app.get<ServerConfig>(ConfigService);
  // Query strings are flat (`a[b]=c` is the key "a[b]"): the API takes no nested parameters, and a
  // nested object with a `constructor` key made class-transformer throw, a 500 instead of a 400.
  // Set before the first middleware: Express fixes its query parser when its router is created.
  app.set('query parser', 'simple');
  // Security headers on every answer, registered before any other middleware so that none of them
  // answers without (NestJS "Helmet"). The API serves JSON only, so its policy allows nothing to load
  // or frame it (OWASP REST Security Cheat Sheet, "Security Headers"); Swagger UI keeps Helmet's
  // default policy, without upgrade-insecure-requests, which breaks it over plain HTTP.
  const apiHeaders = helmet({
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    referrerPolicy: { policy: 'no-referrer' },
  });
  const docsHeaders = helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } });
  const docsPrefix = `/${API_DOCS_PATH}`;
  app.use((req: Request, res: Response, next: NextFunction) =>
    (req.path === docsPrefix || req.path.startsWith(`${docsPrefix}/`) || req.path === `${docsPrefix}-json`
      ? docsHeaders
      : apiHeaders)(req, res, next),
  );
  // The only body parser (see APP_OPTIONS), with its size limit instead of Express's 100 KB default.
  app.useBodyParser('json', { limit: config.get('JSON_BODY_LIMIT_BYTES', { infer: true }) });
  // The client's address behind trusted proxies, for the per-address request limit (NestJS "Rate
  // limiting", Proxies; Express "Behind proxies").
  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }));
  // Only the configured origins (NestJS "CORS"; without `origin` every origin gets `*`). The API
  // authenticates with a bearer header, never cookies, so no credentials are allowed. `Retry-After`
  // is not a CORS-safelisted response header: without exposing it the web app cannot read it.
  app.enableCors({ origin: config.get('CORS_ORIGINS', { infer: true }), exposedHeaders: ['Retry-After'] });
  app.enableShutdownHooks();
  if (config.get('API_DOCS_ENABLED', { infer: true })) {
    const document = new DocumentBuilder()
      .setTitle('FieldSync API')
      .setDescription('Sync protocol of the offline-first field service platform')
      .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'Access token of the user' })
      .build();
    SwaggerModule.setup(API_DOCS_PATH, app, () => SwaggerModule.createDocument(app, document));
  }
  return app;
}

/** Creates the HTTP application with the settings shared by the server entry point and the tests. */
export async function createApp(
  options: NestApplicationOptions = {},
  env?: EnvOverride,
): Promise<NestExpressApplication> {
  return configureApp(
    await NestFactory.create<NestExpressApplication>(await AppModule.forRoot(env), { ...APP_OPTIONS, ...options }),
  );
}
