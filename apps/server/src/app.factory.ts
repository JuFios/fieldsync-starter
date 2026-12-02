import type { NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';
import { Logger, PARAMS_PROVIDER_TOKEN, type Params } from 'nestjs-pino';
import { AppModule } from './app.module';
import { AppConfig, type EnvOverride } from './config';
import { REQUEST_ID_HEADER, requestLogger } from './logging';
import { Metrics } from './metrics';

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
  const config = app.get(AppConfig);
  // Nest's own messages and every `Logger` of the application go to pino as JSON (nestjs-pino,
  // "Usage as NestJS app logger"); messages buffered while the application was built are flushed.
  app.useLogger(app.get(Logger));
  // Query strings are flat (`a[b]=c` is the key "a[b]"): the API takes no nested parameters, and a
  // nested object with a `constructor` key made class-transformer throw, a 500 instead of a 400.
  // Set before the first middleware: Express fixes its query parser when its router is created.
  app.set('query parser', 'simple');
  // The first middleware (after the setting above, which the first one fixes), so every request is
  // timed, refusals by later middleware included.
  app.use(app.get(Metrics).httpMiddleware());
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
  // The client's address behind trusted proxies, for the per-address request limit (NestJS "Rate
  // limiting", Proxies; Express "Behind proxies").
  app.set('trust proxy', config.TRUST_PROXY);
  // Only the configured origins (NestJS "CORS"; without `origin` every origin gets `*`). The API
  // authenticates with a bearer header, never cookies, so no credentials are allowed. `Retry-After`
  // and `X-Request-Id` are not CORS-safelisted response headers: without exposing them the web app
  // cannot read them. Before the body parser, so the answer to a body it refuses has them too.
  app.enableCors({
    origin: config.CORS_ORIGINS,
    exposedHeaders: ['Retry-After', REQUEST_ID_HEADER],
  });
  // Names and logs every request. Before the body parser: a body it refuses (too large, or not JSON)
  // goes straight to the error filter, past every later middleware. After CORS, which answers
  // preflight requests itself, so they are not logged.
  app.use(requestLogger(app.get<Params>(PARAMS_PROVIDER_TOKEN)));
  // The only body parser (see APP_OPTIONS), with its size limit instead of Express's 100 KB default.
  app.useBodyParser('json', { limit: config.JSON_BODY_LIMIT_BYTES });
  app.enableShutdownHooks();
  if (config.API_DOCS_ENABLED) {
    const document = new DocumentBuilder()
      .setTitle('FieldSync API')
      .setDescription('Sync protocol of the offline-first field service platform')
      // addSecurity, not addBearerAuth: the latter marks the token as a JWT, and it is an opaque random value.
      .addSecurity('bearer', { type: 'http', scheme: 'bearer', description: 'Access token of the user (opaque)' })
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
  // bufferLogs: Nest's start-up messages wait for the JSON logger instead of going out as plain text.
  return configureApp(
    await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env), {
      ...APP_OPTIONS,
      bufferLogs: true,
      ...options,
    }),
  );
}
