import { randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import { RequestCancelledError } from './octave.errors';
import { OctaveStatus } from './octave.types';
import type {
  OctaveResponse,
  OctaveState,
  OctaveWorkerFactory,
  OctaveWorkerLike,
  SendOptions,
  TrackedRequest,
} from './octave.types';
import { OctaveWorker } from './octave.worker';
import type { WorkerConfig } from './octave.worker';

/** DI token for overriding how workers are created (used by tests). */
export const OCTAVE_WORKER_FACTORY = 'OCTAVE_WORKER_FACTORY';

/**
 * Pool of Octave workers behind a shared request queue.
 *
 * Requests are queued and dispatched to whichever worker is idle, so throughput
 * scales with `OCTAVE_POOL_SIZE`. The pool owns idempotency (replay + concurrent
 * dedupe by request id); each worker owns its own process lifecycle and stdio.
 *
 * Note: workspace state is per-worker and requests are not pinned to a worker,
 * so cross-request state (e.g. defining `x` then reusing it) only holds with a
 * pool size of 1.
 */
@Injectable()
export class OctaveService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(OctaveService.name);

  private readonly poolSize = num('OCTAVE_POOL_SIZE', 2);
  private readonly maxCachedResults = num('OCTAVE_RESULT_CACHE', 1000);
  private readonly workerConfig: WorkerConfig = {
    bin: process.env.OCTAVE_BIN ?? 'octave-cli',
    args: (process.env.OCTAVE_ARGS ?? '--no-line-editing --quiet').split(' '),
    shutdownGraceMs: num('OCTAVE_SHUTDOWN_GRACE_MS', 5000),
    requestTimeoutMs: num('OCTAVE_REQUEST_TIMEOUT_MS', 30000),
    autoRestart: bool('OCTAVE_AUTO_RESTART', true),
    maxRestartAttempts: num('OCTAVE_MAX_RESTARTS', 10),
    restartBaseDelayMs: num('OCTAVE_RESTART_BASE_MS', 500),
    restartMaxDelayMs: num('OCTAVE_RESTART_MAX_MS', 10000),
    stableUptimeMs: num('OCTAVE_STABLE_UPTIME_MS', 10000),
  };

  private readonly createWorker: OctaveWorkerFactory;
  private readonly workers: OctaveWorkerLike[] = [];
  private readonly queue: TrackedRequest[] = [];
  /** Pending (queued or in-flight) requests by id, for concurrent dedupe. */
  private readonly pending = new Map<string, TrackedRequest>();
  /** Completed responses by id, for idempotent replay. Insertion-ordered LRU. */
  private readonly results = new Map<string, OctaveResponse>();
  /** Session key -> worker id, so a session's requests stay on one worker. */
  private readonly sessionWorker = new Map<string, number>();

  constructor(
    @Optional()
    @Inject(OCTAVE_WORKER_FACTORY)
    factory?: OctaveWorkerFactory,
  ) {
    this.createWorker =
      factory ??
      ((id, onIdle) => new OctaveWorker(id, this.workerConfig, onIdle));
  }

  // === lifecycle ===========================================================

  onModuleInit(): void {
    this.logger.log(`Starting Octave pool (size ${this.poolSize})`);
    for (let i = 0; i < this.poolSize; i += 1) {
      const worker = this.createWorker(i, () => this.pump());
      this.workers.push(worker);
      worker.start();
    }
  }

  async onApplicationShutdown(signal?: string): Promise<void> {
    this.logger.log(`Application shutting down${signal ? ` (${signal})` : ''}`);
    while (this.queue.length) {
      this.queue.shift()!.reject(new Error('Octave service stopping'));
    }
    await Promise.all(this.workers.map((w) => w.stop()));
  }

  // === request/response ====================================================

  /**
   * Evaluate `code` in Octave and resolve with the routed response.
   *
   * `requestId` doubles as an idempotency key: a completed id replays its cached
   * response, and a still-pending id returns the same in-flight promise instead
   * of enqueueing a duplicate. Omit it for a fresh, non-idempotent call.
   */
  send(code: string, opts: SendOptions = {}): Promise<OctaveResponse> {
    const id = opts.requestId ?? randomUUID();

    const cached = this.results.get(id);
    if (cached) {
      this.logger.debug(`Idempotent replay for request ${id}`);
      return Promise.resolve(cached);
    }
    const existing = this.pending.get(id);
    if (existing) {
      this.logger.debug(`Deduping concurrent request ${id}`);
      return existing.promise;
    }

    const req: TrackedRequest = {
      id,
      code,
      session: opts.session,
      enqueuedAt: Date.now(),
    } as TrackedRequest;
    req.promise = new Promise<OctaveResponse>((resolve, reject) => {
      // Wrap settlement so the pool maintains its cache/dedupe bookkeeping
      // regardless of which worker completes the request.
      req.resolve = (response) => {
        this.cacheResult(response);
        this.pending.delete(id);
        resolve(response);
      };
      req.reject = (err) => {
        this.pending.delete(id);
        reject(err);
      };
    });

    this.pending.set(id, req);
    this.queue.push(req);
    this.pump();
    return req.promise;
  }

  /**
   * Dispatch queued requests, honouring session affinity. Scanned in order so
   * per-session FIFO holds: a session's later requests skip while its pinned
   * worker is busy, preserving their relative order.
   */
  private pump(): void {
    for (let i = 0; i < this.queue.length; ) {
      const worker = this.pickWorker(this.queue[i]);
      if (worker) {
        const [req] = this.queue.splice(i, 1);
        worker.execute(req);
      } else {
        i += 1;
      }
    }
  }

  /** Choose a ready worker for a request, respecting session pinning. */
  private pickWorker(req: TrackedRequest): OctaveWorkerLike | null {
    if (req.session === undefined) {
      return this.workers.find((w) => w.isReady) ?? null;
    }

    const boundId = this.sessionWorker.get(req.session);
    if (boundId !== undefined) {
      const bound = this.workers.find((w) => w.id === boundId);
      // Session is pinned: wait for that worker rather than using another.
      return bound?.isReady ? bound : null;
    }

    // First request for this session: bind it to the ready worker hosting the
    // fewest sessions. This spreads sessions out so they stay workspace-isolated
    // while workers are available (once sessions outnumber workers they share a
    // worker, and thus a workspace).
    const ready = this.workers.filter((w) => w.isReady);
    if (!ready.length) return null;

    const load = new Map<number, number>();
    for (const id of this.sessionWorker.values()) {
      load.set(id, (load.get(id) ?? 0) + 1);
    }
    const chosen = ready.reduce((best, w) =>
      (load.get(w.id) ?? 0) < (load.get(best.id) ?? 0) ? w : best,
    );
    this.sessionWorker.set(req.session, chosen.id);
    return chosen;
  }

  private cacheResult(res: OctaveResponse): void {
    this.results.set(res.requestId, res);
    if (this.results.size > this.maxCachedResults) {
      const oldest = this.results.keys().next().value;
      if (oldest !== undefined) this.results.delete(oldest);
    }
  }

  /**
   * Cancel a pending request by id. A queued request is dropped before it runs;
   * an in-flight request is interrupted (its worker is killed and restarted).
   * Returns false if the id is unknown or already completed. The cancelled
   * request's promise rejects with a RequestCancelledError.
   */
  cancel(requestId: string): boolean {
    const queuedIdx = this.queue.findIndex((r) => r.id === requestId);
    if (queuedIdx !== -1) {
      const [req] = this.queue.splice(queuedIdx, 1);
      req.reject(new RequestCancelledError(requestId));
      return true;
    }
    const worker = this.workers.find(
      (w) => w.getState().inFlight === requestId,
    );
    return worker ? worker.cancel() : false;
  }

  // === management ==========================================================

  async restart(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.restart()));
  }

  get isRunning(): boolean {
    return this.workers.some(
      (w) => w.getState().status === OctaveStatus.Running,
    );
  }

  getState(): OctaveState {
    return {
      poolSize: this.poolSize,
      queued: this.queue.length,
      sessions: this.sessionWorker.size,
      workers: this.workers.map((w) => w.getState()),
    };
  }
}

function num(key: string, fallback: number): number {
  const raw = process.env[key];
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined) return fallback;
  return raw !== 'false' && raw !== '0';
}
