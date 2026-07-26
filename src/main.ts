import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Required for OnApplicationShutdown/OnModuleDestroy to fire on SIGINT/SIGTERM,
  // so the Octave child process is torn down gracefully.
  app.enableShutdownHooks();

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
