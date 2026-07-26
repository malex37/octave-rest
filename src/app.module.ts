import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { OctaveModule } from './octave/octave.module';
import { DocsController } from './docs/docs.controller';

@Module({
  imports: [OctaveModule],
  controllers: [AppController, DocsController],
  providers: [AppService],
})
export class AppModule {}
