import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
} from '@nestjs/common';
import { RequestCancelledError } from './octave.errors';
import { OctaveService } from './octave.service';
import type { OctaveResponse, OctaveState } from './octave.types';

interface EvalDto {
  /** Octave code to evaluate. */
  code?: string;
  /** Optional idempotency key; may also be sent as the Idempotency-Key header. */
  requestId?: string;
  /** Optional session key pinning this request to a worker (persistent workspace). */
  session?: string;
}

@Controller('octave')
export class OctaveController {
  constructor(private readonly octave: OctaveService) {}

  /**
   * Evaluate code in Octave. Idempotent when a request id is supplied (via body
   * `requestId` or the `Idempotency-Key` header): repeat calls with the same id
   * return the original response instead of re-executing.
   */
  @Post('eval')
  @HttpCode(200)
  async eval(
    @Body() dto: EvalDto,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Headers('x-octave-session') sessionHeader?: string,
  ): Promise<OctaveResponse> {
    if (!dto?.code || typeof dto.code !== 'string') {
      throw new BadRequestException('`code` is required');
    }
    try {
      return await this.octave.send(dto.code, {
        requestId: dto.requestId ?? idempotencyKey,
        session: dto.session ?? sessionHeader,
      });
    } catch (err) {
      if (err instanceof RequestCancelledError) {
        throw new ConflictException(err.message);
      }
      throw err;
    }
  }

  /** Cancel a pending/in-flight request by id. */
  @Post('cancel/:requestId')
  @HttpCode(200)
  cancel(
    @Param('requestId') requestId: string,
  ): { requestId: string; cancelled: boolean } {
    return { requestId, cancelled: this.octave.cancel(requestId) };
  }

  @Get('status')
  status(): OctaveState {
    return this.octave.getState();
  }

  @Post('restart')
  @HttpCode(202)
  async restart(): Promise<OctaveState> {
    await this.octave.restart();
    return this.octave.getState();
  }
}
