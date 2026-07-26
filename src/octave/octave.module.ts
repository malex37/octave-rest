import { Module } from '@nestjs/common';
import { OctaveController } from './octave.controller';
import { OctaveGateway } from './octave.gateway';
import { OctaveService } from './octave.service';

@Module({
  controllers: [OctaveController],
  providers: [OctaveService, OctaveGateway],
  exports: [OctaveService],
})
export class OctaveModule {}
