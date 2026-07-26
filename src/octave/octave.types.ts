export enum OctaveStatus {
  Stopped = 'stopped',
  Starting = 'starting',
  Running = 'running',
  Crashed = 'crashed',
}

/** The result of evaluating a single request against Octave. */
export interface OctaveResponse {
  /** The request id this response is routed to (caller-supplied or generated). */
  requestId: string;
  /** True when the code ran without raising an Octave error. */
  ok: boolean;
  /**
   * The evaluated value (Octave's `ans`) decoded from JSON, present when the
   * code produced a value (e.g. an expression rather than a `;`-terminated
   * statement). Numbers, matrices, structs, strings map to their JSON forms.
   */
  result?: unknown;
  /** Octave class of the result, e.g. 'double', 'char', 'struct', 'cell'. */
  resultClass?: string;
  /** Everything Octave wrote to stdout for this request. */
  stdout: string;
  /** Error message / warnings Octave wrote to stderr for this request. */
  stderr: string;
  /** Wall-clock time from dispatch to completion. */
  durationMs: number;
}

/**
 * A request tracked by the pool from enqueue through completion. `resolve` and
 * `reject` settle the caller-facing promise; the pool wraps them to also manage
 * the idempotency cache and dedupe map.
 */
export interface TrackedRequest {
  /** Caller-facing id, also the idempotency key. */
  id: string;
  /** The raw Octave code to evaluate. */
  code: string;
  /** Optional session key pinning this request to a specific worker. */
  session?: string;
  promise: Promise<OctaveResponse>;
  resolve: (r: OctaveResponse) => void;
  reject: (e: Error) => void;
  enqueuedAt: number;
}

/** Options for a single evaluation. */
export interface SendOptions {
  /** Idempotency key: replays a completed response, dedupes concurrent calls. */
  requestId?: string;
  /**
   * Session key. All requests sharing a session are routed to the same worker,
   * so its Octave workspace (variables) persists across them. A session's worker
   * losing its process (crash/restart) resets that session's workspace.
   */
  session?: string;
}

export interface OctaveWorkerState {
  id: number;
  status: OctaveStatus;
  pid: number | undefined;
  startedAt: Date | undefined;
  /** Id of the request this worker is currently executing, if any. */
  inFlight: string | undefined;
}

export interface OctaveState {
  poolSize: number;
  /** Requests waiting for a free worker. */
  queued: number;
  /** Number of active session→worker bindings. */
  sessions: number;
  workers: OctaveWorkerState[];
}

/**
 * The surface the pool depends on. Implemented by OctaveWorker in production and
 * by fakes in tests, so the pool's queue/idempotency logic can be tested without
 * spawning real processes.
 */
export interface OctaveWorkerLike {
  readonly id: number;
  start(): void;
  stop(): Promise<void>;
  restart(): Promise<void>;
  /** Dispatch a request. Only called by the pool when `isReady` is true. */
  execute(req: TrackedRequest): void;
  /**
   * Cancel the in-flight request, interrupting the running computation.
   * Returns true if there was one to cancel.
   */
  cancel(): boolean;
  /** Running and idle — safe to receive a request. */
  readonly isReady: boolean;
  readonly isBusy: boolean;
  getState(): OctaveWorkerState;
}

/** Creates a worker bound to a pool `onIdle` callback (invoked when it frees up). */
export type OctaveWorkerFactory = (
  id: number,
  onIdle: () => void,
) => OctaveWorkerLike;
