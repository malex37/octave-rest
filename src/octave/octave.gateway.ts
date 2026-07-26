import {
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WsException,
} from '@nestjs/websockets';
import { RequestCancelledError } from './octave.errors';
import { OctaveService } from './octave.service';
import type { OctaveResponse, OctaveState } from './octave.types';

interface EvalMessage {
  code?: string;
  /** Optional idempotency key — same semantics as the REST endpoint. */
  requestId?: string;
  /** Optional session key pinning this request to a worker (persistent workspace). */
  session?: string;
}

/**
 * WebSocket transport over the shared OctaveService. Handlers return their value
 * as the socket.io acknowledgement, giving clients request/response semantics:
 *
 *   socket.emit('octave:eval', { code: '1+1' }, (res) => { ... });
 *
 * Because it uses the same OctaveService.send(), idempotency, pooling and
 * crash-restart behave identically to the REST layer.
 */
@WebSocketGateway({ cors: { origin: '*' } })
export class OctaveGateway {
  constructor(private readonly octave: OctaveService) {}

  @SubscribeMessage('octave:eval')
  async eval(@MessageBody() msg: EvalMessage): Promise<OctaveResponse> {
    if (!msg?.code || typeof msg.code !== 'string') {
      throw new WsException('`code` is required');
    }
    try {
      return await this.octave.send(msg.code, {
        requestId: msg.requestId,
        session: msg.session,
      });
    } catch (err) {
      if (err instanceof RequestCancelledError) {
        throw new WsException(err.message);
      }
      throw err;
    }
  }

  @SubscribeMessage('octave:cancel')
  cancel(
    @MessageBody() msg: { requestId?: string },
  ): { requestId: string; cancelled: boolean } {
    if (!msg?.requestId) {
      throw new WsException('`requestId` is required');
    }
    return { requestId: msg.requestId, cancelled: this.octave.cancel(msg.requestId) };
  }

  @SubscribeMessage('octave:status')
  status(): OctaveState {
    return this.octave.getState();
  }
}
