import { EventEmitter } from 'node:events';
import { RequestCancelledError } from './octave.errors';
import { OctaveStatus, TrackedRequest } from './octave.types';
import { OctaveWorker, SpawnFn, WorkerConfig } from './octave.worker';

class FakeStdin extends EventEmitter {
  readonly writes: string[] = [];
  ended = false;
  write(s: string): boolean {
    this.writes.push(s);
    return true;
  }
  end(s?: string): void {
    if (s) this.writes.push(s);
    this.ended = true;
  }
}

class FakeChild extends EventEmitter {
  pid = 4242;
  killed = false;
  readonly stdin = new FakeStdin();
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killSignals: string[] = [];

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
    if (this.killed) return true;
    this.killed = true;
    this.killSignals.push(String(signal));
    // A real process emits 'exit' after a fatal signal; model that here.
    this.emit('exit', null, signal);
    return true;
  }
}

const config: WorkerConfig = {
  bin: 'octave-cli',
  args: ['--no-line-editing', '--quiet'],
  shutdownGraceMs: 1000,
  requestTimeoutMs: 1000,
  autoRestart: true,
  maxRestartAttempts: 3,
  restartBaseDelayMs: 100,
  restartMaxDelayMs: 1000,
  stableUptimeMs: 5000,
};

function makeReq(id: string, code: string): TrackedRequest {
  const req = { id, code, enqueuedAt: Date.now() } as TrackedRequest;
  req.promise = new Promise((resolve, reject) => {
    req.resolve = resolve;
    req.reject = reject;
  });
  return req;
}

/** Pull the generated per-execution markers out of the code sent to stdin. */
function markersFrom(child: FakeChild): {
  result: string;
  cls: string;
  end: string;
} {
  const wrapped = child.stdin.writes.find((w) => w.includes('__OCTAVE_REQ_'));
  if (!wrapped) throw new Error('no wrapped code written to stdin');
  const token = /__OCTAVE_REQ_([a-f0-9]+)_END__/.exec(wrapped)![1];
  return {
    result: `__OCTAVE_REQ_${token}_RESULT__`,
    cls: `__OCTAVE_REQ_${token}_CLASS__`,
    end: `__OCTAVE_REQ_${token}_END__`,
  };
}

/** Build the stdout Octave would emit for a completed request. */
function reply(
  m: { result: string; cls: string; end: string },
  opts: { stdout?: string; json?: string; cls?: string; status?: 0 | 1 },
): Buffer {
  const { stdout = '', json = '', cls = '', status = 1 } = opts;
  return Buffer.from(
    `${stdout ? stdout + '\n' : ''}${m.result}${json}\n${m.cls}${cls}\n${m.end}:${status}\n`,
  );
}

describe('OctaveWorker', () => {
  let children: FakeChild[];
  let spawnFn: SpawnFn;
  let idleCalls: number;
  let worker: OctaveWorker;

  beforeEach(() => {
    children = [];
    idleCalls = 0;
    spawnFn = (() => {
      const c = new FakeChild();
      children.push(c);
      return c;
    }) as unknown as SpawnFn;
    worker = new OctaveWorker(0, config, () => idleCalls++, spawnFn);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await worker.stop().catch(() => undefined);
  });

  it('becomes ready and signals idle on spawn', () => {
    worker.start();
    expect(worker.getState().status).toBe(OctaveStatus.Starting);
    expect(worker.isReady).toBe(false);

    children[0].emit('spawn');

    expect(worker.isReady).toBe(true);
    expect(worker.getState().status).toBe(OctaveStatus.Running);
    expect(idleCalls).toBe(1);
    expect(
      children[0].stdin.writes.some((w) => w.includes('page_screen_output')),
    ).toBe(true);
  });

  it('routes a successful response with a structured result', async () => {
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id1', '1+1');
    worker.execute(req);
    expect(worker.isBusy).toBe(true);

    const m = markersFrom(children[0]);
    children[0].stdout.emit(
      'data',
      reply(m, { stdout: 'ans = 2', json: '2', cls: 'double' }),
    );

    await expect(req.promise).resolves.toMatchObject({
      requestId: 'id1',
      ok: true,
      stdout: 'ans = 2',
      stderr: '',
      result: 2,
      resultClass: 'double',
    });
    expect(worker.isReady).toBe(true); // freed for the next request
    expect(idleCalls).toBe(2); // spawn + completion
  });

  it('decodes matrix and struct results from JSON', async () => {
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id1b', 'struct("a", [1 2 3])');
    worker.execute(req);
    const m = markersFrom(children[0]);
    children[0].stdout.emit(
      'data',
      reply(m, { json: '{"a":[1,2,3]}', cls: 'struct' }),
    );

    await expect(req.promise).resolves.toMatchObject({
      result: { a: [1, 2, 3] },
      resultClass: 'struct',
    });
  });

  it('reports ok:false, captures stderr, and omits result on an Octave error', async () => {
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id2', 'error("boom")');
    worker.execute(req);
    const m = markersFrom(children[0]);

    children[0].stderr.emit('data', Buffer.from('boom\n'));
    // No `ans` produced -> empty result/class fields.
    children[0].stdout.emit('data', reply(m, { status: 0 }));

    const res = await req.promise;
    expect(res).toMatchObject({ ok: false, stdout: '', stderr: 'boom' });
    expect(res.result).toBeUndefined();
    expect(res.resultClass).toBeUndefined();
  });

  it('waits for the status digit when the end marker is split across chunks', async () => {
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id3', 'disp(1)');
    worker.execute(req);
    const m = markersFrom(children[0]);

    let settled = false;
    void req.promise.then(() => (settled = true));

    // Everything up to and including the end marker, but no status digit yet.
    children[0].stdout.emit(
      'data',
      Buffer.from(`1\n${m.result}\n${m.cls}\n${m.end}`),
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(worker.isBusy).toBe(true);

    children[0].stdout.emit('data', Buffer.from(':1\n'));
    await expect(req.promise).resolves.toMatchObject({ stdout: '1', ok: true });
  });

  it('times out a wedged request and restarts the process', async () => {
    jest.useFakeTimers();
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id4', 'while true; end');
    worker.execute(req);

    jest.advanceTimersByTime(config.requestTimeoutMs + 1);

    await expect(req.promise).rejects.toThrow('timed out');
    expect(children[0].killSignals).toContain('SIGKILL');

    // SIGKILL -> exit -> scheduled restart -> new child spawned.
    jest.advanceTimersByTime(config.restartBaseDelayMs + 1);
    expect(children).toHaveLength(2);
  });

  it('fails the in-flight request and restarts on an unexpected exit', async () => {
    jest.useFakeTimers();
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id5', 'x = 1');
    worker.execute(req);

    children[0].emit('exit', 1, null); // crash

    await expect(req.promise).rejects.toThrow('exited unexpectedly');
    expect(worker.getState().status).toBe(OctaveStatus.Crashed);

    jest.advanceTimersByTime(config.restartBaseDelayMs + 1);
    expect(children).toHaveLength(2);
  });

  it('cancels an in-flight request and restarts the process', async () => {
    jest.useFakeTimers();
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id7', 'while true; end');
    worker.execute(req);

    expect(worker.cancel()).toBe(true);
    await expect(req.promise).rejects.toBeInstanceOf(RequestCancelledError);
    expect(children[0].killSignals).toContain('SIGKILL');

    // Killed process -> crash path -> restart.
    jest.advanceTimersByTime(config.restartBaseDelayMs + 1);
    expect(children).toHaveLength(2);
  });

  it('cancel is a no-op when idle', () => {
    worker.start();
    children[0].emit('spawn');
    expect(worker.cancel()).toBe(false);
  });

  it('stops gracefully without restarting', async () => {
    worker.start();
    children[0].emit('spawn');

    const req = makeReq('id6', 'pause');
    worker.execute(req);

    await worker.stop();

    await expect(req.promise).rejects.toThrow('stopping');
    expect(worker.getState().status).toBe(OctaveStatus.Stopped);
    expect(children[0].stdin.ended).toBe(true);
    // No restart was scheduled by an intentional stop.
    expect(children).toHaveLength(1);
  });
});
