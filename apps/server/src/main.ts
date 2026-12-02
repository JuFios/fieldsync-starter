import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { createApp } from './app.factory';
import { AppConfig } from './config';
import { describeStartupError } from './startup-error';

async function bootstrap() {
  // Nest would otherwise abort the process (SIGABRT, core dump) on a bootstrap error and skip the
  // handler below, which prints it without the error's properties.
  const app = await createApp({ abortOnError: false });
  const port = app.get(AppConfig).PORT;
  await app.listen(port);
  new Logger('Bootstrap').log({ event: 'server.listening', port }, 'fieldsync server listening');
}

bootstrap().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error(describeStartupError(err));
  process.exit(1);
});
