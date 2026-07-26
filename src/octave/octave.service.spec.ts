import { RequestCancelledError } from './octave.errors';
import { OCTAVE_WORKER_FACTORY, OctaveService } from './octave.service';
import {
  OctaveResponse,
  OctaveStatus,
  OctaveWorkerFactory,
  OctaveWorkerLike,
  OctaveWorkerState,
  TrackedRequest,
} from './octave.types';

/** In-memory worker double: records dispatches and is completed by the test. */
class FakeWorker implements OctaveWorkerLike {
  status: OctaveStatus = OctaveStatus.Stopped;
  current: TrackedRequest | null = null;
  readonly executed: TrackedRequest[] = [];

  constructor(
    readonly id: number,
    private readonly onIdle: () => void,
  ) {}

  start(): void {
    this.status = OctaveStatus.Running;
    this.onIdle();
  }

  async stop(): Promise<void> {
    if (this.current) {
      this.current.reject(new Error('worker stopping'));
      this.current = null;
    }
    this.status = OctaveStatus.Stopped;
  }

  async restart(): Promise<void> {}

  execute(req: TrackedRequest): void {
    this.current = req;
    this.executed.push(req);
  }

  cancel(): boolean {
    if (!this.current) return false;
    const req = this.current;
    this.current = null;
    req.reject(new RequestCancelledError(req.id));
    this.onIdle();
    return true;
  }

  get isReady(): boolean {
    return this.status === OctaveStatus.Running && !this.current;
  }

  get isBusy(): boolean {
    return this.current !== null;
  }

  getState(): OctaveWorkerState {
    return {
      id: this.id,
      status: this.status,
      pid: this.status === OctaveStatus.Running ? 1000 + this.id : undefined,
      startedAt: undefined,
      inFlight: this.current?.id,
    };
  }

  // --- test helpers ---
  complete(res: Partial<OctaveResponse> = {}): void {
    const req = this.current!;
    this.current = null;
    req.resolve({
      requestId: req.id,
      ok: true,
      stdout: '',
      stderr: '',
      durationMs: 0,
      ...res,
    });
    this.onIdle();
  }

  fail(err: Error): void {
    const req = this.current!;
    this.current = null;
    req.reject(err);
    this.onIdle();
  }
}

function makePool(poolSize: number): {
  service: OctaveService;
  workers: FakeWorker[];
} {
  process.env.OCTAVE_POOL_SIZE = String(poolSize);
  const workers: FakeWorker[] = [];
  const factory: OctaveWorkerFactory = (id, onIdle) => {
    const w = new FakeWorker(id, onIdle);
    workers.push(w);
    return w;
  };
  const service = new OctaveService(factory);
  service.onModuleInit();
  return { service, workers };
}

describe('OctaveService (pool)', () => {
  afterEach(() => {
    delete process.env.OCTAVE_POOL_SIZE;
  });

  it('spreads queued requests across idle workers', async () => {
    const { service, workers } = makePool(2);

    const p1 = service.send('a');
    const p2 = service.send('b');

    expect(workers[0].executed.map((r) => r.code)).toEqual(['a']);
    expect(workers[1].executed.map((r) => r.code)).toEqual(['b']);

    workers[0].complete({ stdout: 'A' });
    workers[1].complete({ stdout: 'B' });

    await expect(p1).resolves.toMatchObject({ stdout: 'A' });
    await expect(p2).resolves.toMatchObject({ stdout: 'B' });
  });

  it('queues when all workers are busy and dispatches on free', async () => {
    const { service, workers } = makePool(2);

    service.send('a');
    service.send('b');
    const p3 = service.send('c');

    expect(service.getState().queued).toBe(1);
    expect(workers.every((w) => w.isBusy)).toBe(true);

    workers[0].complete({ stdout: 'A' });

    expect(workers[0].executed.map((r) => r.code)).toEqual(['a', 'c']);
    expect(service.getState().queued).toBe(0);

    workers[0].complete({ stdout: 'C' });
    await expect(p3).resolves.toMatchObject({ requestId: expect.any(String) });
  });

  it('routes each response to its originating request id, even out of order', async () => {
    const { service, workers } = makePool(2);

    const pa = service.send('a', { requestId: 'id-a' });
    const pb = service.send('b', { requestId: 'id-b' });

    // Complete the second worker first.
    workers[1].complete({ stdout: 'B' });
    workers[0].complete({ stdout: 'A' });

    const [ra, rb] = await Promise.all([pa, pb]);
    expect(ra).toMatchObject({ requestId: 'id-a', stdout: 'A' });
    expect(rb).toMatchObject({ requestId: 'id-b', stdout: 'B' });
  });

  it('replays a cached response for a completed request id (idempotent)', async () => {
    const { service, workers } = makePool(1);

    const p1 = service.send('first', { requestId: 'dup' });
    workers[0].complete({ stdout: 'first-result' });
    await p1;

    // Same id, different code — must return the original, without re-executing.
    const p2 = service.send('second', { requestId: 'dup' });
    await expect(p2).resolves.toMatchObject({ stdout: 'first-result' });
    expect(workers[0].executed).toHaveLength(1);
  });

  it('dedupes concurrent requests with the same id', async () => {
    const { service, workers } = makePool(1);

    const p1 = service.send('x', { requestId: 'dup' });
    const p2 = service.send('x', { requestId: 'dup' });

    expect(p1).toBe(p2);
    expect(workers[0].executed).toHaveLength(1);

    workers[0].complete({ stdout: 'z' });
    await expect(p1).resolves.toMatchObject({ stdout: 'z' });
  });

  it('generates a unique id when none is supplied', async () => {
    const { service, workers } = makePool(2);

    service.send('a');
    service.send('b');

    expect(workers[0].executed).toHaveLength(1);
    expect(workers[1].executed).toHaveLength(1);
    expect(workers[0].executed[0].id).not.toBe(workers[1].executed[0].id);
  });

  it('propagates rejection and does not cache it (allowing retry)', async () => {
    const { service, workers } = makePool(1);

    const p1 = service.send('boom', { requestId: 'rid' });
    workers[0].fail(new Error('crashed'));
    await expect(p1).rejects.toThrow('crashed');

    // A rejected id is not cached, so the same id executes again.
    const p2 = service.send('again', { requestId: 'rid' });
    expect(workers[0].executed).toHaveLength(2);
    workers[0].complete({ stdout: 'ok' });
    await expect(p2).resolves.toMatchObject({ stdout: 'ok' });
  });

  it('aggregates pool state', () => {
    const { service } = makePool(2);
    const state = service.getState();

    expect(state.poolSize).toBe(2);
    expect(state.workers).toHaveLength(2);
    expect(state.queued).toBe(0);
    expect(state.sessions).toBe(0);
    expect(state.workers.map((w) => w.status)).toEqual([
      OctaveStatus.Running,
      OctaveStatus.Running,
    ]);
  });

  describe('session affinity', () => {
    it('pins a session to the same worker across requests', async () => {
      const { service, workers } = makePool(2);

      const p1 = service.send('x = 1;', { session: 's1' });
      expect(workers[0].executed.map((r) => r.code)).toEqual(['x = 1;']);
      workers[0].complete();
      await p1;

      // Both workers are now idle; the session must return to worker 0.
      const p2 = service.send('x + 1', { session: 's1' });
      expect(workers[0].executed.map((r) => r.code)).toEqual(['x = 1;', 'x + 1']);
      expect(workers[1].executed).toHaveLength(0);
      workers[0].complete();
      await p2;
    });

    it('waits for the pinned worker instead of using an idle one', () => {
      const { service, workers } = makePool(2);

      service.send('a', { session: 's1' }); // -> worker 0, now busy
      service.send('b', { session: 's1' }); // pinned to worker 0 -> queued

      expect(workers[0].isBusy).toBe(true);
      expect(workers[1].isBusy).toBe(false); // left idle deliberately
      expect(service.getState().queued).toBe(1);

      workers[0].complete();
      expect(workers[0].executed.map((r) => r.code)).toEqual(['a', 'b']);
      expect(workers[1].executed).toHaveLength(0);
    });

    it('binds different sessions to different workers', () => {
      const { service, workers } = makePool(2);

      service.send('a', { session: 's1' });
      service.send('b', { session: 's2' });

      expect(workers[0].executed.map((r) => r.code)).toEqual(['a']);
      expect(workers[1].executed.map((r) => r.code)).toEqual(['b']);
      expect(service.getState().sessions).toBe(2);
    });
  });

  describe('cancellation', () => {
    it('drops a queued request without running it', async () => {
      const { service, workers } = makePool(1);

      service.send('a', { requestId: 'first' }); // in-flight
      const queued = service.send('b', { requestId: 'later' }); // queued

      expect(service.cancel('later')).toBe(true);
      await expect(queued).rejects.toBeInstanceOf(RequestCancelledError);
      expect(service.getState().queued).toBe(0);
      // The queued request never reached a worker.
      expect(workers[0].executed.map((r) => r.id)).toEqual(['first']);
    });

    it('interrupts an in-flight request via its worker', async () => {
      const { service, workers } = makePool(1);

      const p = service.send('long', { requestId: 'run' });
      expect(workers[0].isBusy).toBe(true);

      expect(service.cancel('run')).toBe(true);
      await expect(p).rejects.toBeInstanceOf(RequestCancelledError);
      expect(workers[0].isBusy).toBe(false);
    });

    it('returns false for an unknown or completed request', async () => {
      const { service, workers } = makePool(1);

      const p = service.send('a', { requestId: 'done' });
      workers[0].complete({ stdout: 'ok' });
      await p;

      expect(service.cancel('done')).toBe(false);
      expect(service.cancel('never-existed')).toBe(false);
    });
  });

  it('rejects queued and in-flight requests on shutdown', async () => {
    const { service, workers } = makePool(1);

    const p1 = service.send('a'); // in-flight on worker 0
    const p2 = service.send('b'); // queued

    await service.onApplicationShutdown('SIGTERM');

    await expect(p1).rejects.toThrow('worker stopping');
    await expect(p2).rejects.toThrow('Octave service stopping');
    expect(workers[0].status).toBe(OctaveStatus.Stopped);
  });
});
