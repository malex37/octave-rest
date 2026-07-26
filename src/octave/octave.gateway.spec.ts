import { WsException } from '@nestjs/websockets';
import { OctaveGateway } from './octave.gateway';
import { OctaveService } from './octave.service';
import { OctaveResponse, OctaveState, OctaveStatus } from './octave.types';

describe('OctaveGateway', () => {
  let octave: jest.Mocked<Pick<OctaveService, 'send' | 'getState' | 'cancel'>>;
  let gateway: OctaveGateway;

  beforeEach(() => {
    octave = { send: jest.fn(), getState: jest.fn(), cancel: jest.fn() };
    gateway = new OctaveGateway(octave as unknown as OctaveService);
  });

  it('delegates eval to OctaveService.send with the request id', async () => {
    const response: OctaveResponse = {
      requestId: 'r1',
      ok: true,
      stdout: 'ans = 2',
      stderr: '',
      durationMs: 3,
    };
    octave.send.mockResolvedValue(response);

    await expect(
      gateway.eval({ code: '1+1', requestId: 'r1', session: 's1' }),
    ).resolves.toBe(response);
    expect(octave.send).toHaveBeenCalledWith('1+1', {
      requestId: 'r1',
      session: 's1',
    });
  });

  it('rejects a message without code', async () => {
    await expect(gateway.eval({} as { code?: string })).rejects.toThrow(
      WsException,
    );
    expect(octave.send).not.toHaveBeenCalled();
  });

  it('delegates cancel to OctaveService.cancel', () => {
    octave.cancel.mockReturnValue(true);
    expect(gateway.cancel({ requestId: 'r1' })).toEqual({
      requestId: 'r1',
      cancelled: true,
    });
    expect(octave.cancel).toHaveBeenCalledWith('r1');
  });

  it('rejects a cancel without a requestId', () => {
    expect(() => gateway.cancel({})).toThrow(WsException);
    expect(octave.cancel).not.toHaveBeenCalled();
  });

  it('returns pool state for status', () => {
    const state: OctaveState = {
      poolSize: 2,
      queued: 0,
      workers: [
        {
          id: 0,
          status: OctaveStatus.Running,
          pid: 1,
          startedAt: undefined,
          inFlight: undefined,
        },
      ],
    };
    octave.getState.mockReturnValue(state);

    expect(gateway.status()).toBe(state);
  });
});
