import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { RequestCancelledError } from './octave.errors';
import {
  OctaveResponse,
  OctaveStatus,
  OctaveWorkerLike,
  OctaveWorkerState,
  TrackedRequest,
} from './octave.types';

export interface WorkerConfig {
  bin: string;
  args: string[];
  shutdownGraceMs: number;
  requestTimeoutMs: number;
  autoRestart: boolean;
  maxRestartAttempts: number;
  restartBaseDelayMs: number;
  restartMaxDelayMs: number;
  stableUptimeMs: number;
}

/** Signature of `child_process.spawn`, injectable so tests can supply a fake. */
export type SpawnFn = (
  command: string,
  args: string[],
  options: { stdio: ['pipe', 'pipe', 'pipe'] },
) => ChildProcessWithoutNullStreams;

/** What the worker is currently executing, plus its per-execution framing. */
interface Execution {
  req: TrackedRequest;
  /** Sentinel closing the request: `__OCTAVE_REQ_<token>_END__:<status>`. */
  endMarker: string;
  /** Precedes the JSON-encoded result value on stdout. */
  resultMarker: string;
  /** Precedes the result's Octave class name on stdout. */
  classMarker: string;
  dispatchedAt: number;
  timer: NodeJS.Timeout;
}

/**
 * Owns a single long-lived Octave child process and runs one request at a time.
 *
 * Each request's code is wrapped in try/catch and followed by a `printf` of a
 * unique sentinel, so completion (and success/failure) can be detected on stdout
 * and routed back to the originating request. Unexpected exits trigger
 * exponential-backoff restarts; the pool is notified via `onIdle` whenever the
 * worker becomes free to take work.
 */
export class OctaveWorker implements OctaveWorkerLike {
  private readonly logger: Logger;
  private child: ChildProcessWithoutNullStreams | null = null;
  private status: OctaveStatus = OctaveStatus.Stopped;
  private startedAt?: Date;
  private stopping = false;
  private restartAttempts = 0;
  private restartTimer?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;
  private current: Execution | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';

  constructor(
    readonly id: number,
    private readonly config: WorkerConfig,
    private readonly onIdle: () => void,
    private readonly spawnFn: SpawnFn = spawn,
  ) {
    this.logger = new Logger(`OctaveWorker#${id}`);
  }

  get isReady(): boolean {
    return this.status === OctaveStatus.Running && !this.current && !!this.child;
  }

  get isBusy(): boolean {
    return this.current !== null;
  }

  getState(): OctaveWorkerState {
    return {
      id: this.id,
      status: this.status,
      pid: this.child?.pid,
      startedAt: this.startedAt,
      inFlight: this.current?.req.id,
    };
  }

  // === lifecycle ===========================================================

  start(): void {
    this.clearRestartTimer();
    if (this.child && !this.child.killed) {
      this.logger.warn('Worker already running; start() ignored');
      return;
    }

    this.logger.log(`Spawning: ${this.config.bin} ${this.config.args.join(' ')}`);
    this.status = OctaveStatus.Starting;
    this.stopping = false;

    const child = this.spawnFn(this.config.bin, this.config.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.once('spawn', () => {
      this.status = OctaveStatus.Running;
      this.startedAt = new Date();
      this.logger.log(`Started (pid ${child.pid})`);
      // Disable the pager so large output never blocks on a `--More--` prompt.
      child.stdin.write('page_screen_output(0); page_output_immediately(1);\n');
      // Reset the restart counter once the process proves stable.
      this.stableTimer = setTimeout(() => {
        this.restartAttempts = 0;
      }, this.config.stableUptimeMs);
      this.onIdle();
    });

    child.once('error', (err) => {
      this.status = OctaveStatus.Crashed;
      this.logger.error(`Failed to spawn: ${err.message}`);
      this.child = null;
      this.failCurrent(new Error(`Octave spawn error: ${err.message}`));
      this.scheduleRestart();
    });

    child.once('exit', (code, signal) => {
      this.clearStableTimer();
      this.child = null;
      const detail = signal ? `signal ${signal}` : `code ${code}`;
      if (this.stopping) {
        this.status = OctaveStatus.Stopped;
        this.logger.log(`Exited (${detail})`);
        return;
      }
      this.status = OctaveStatus.Crashed;
      this.logger.error(`Exited unexpectedly (${detail})`);
      this.failCurrent(new Error(`Octave exited unexpectedly (${detail})`));
      this.scheduleRestart();
    });

    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on('error', (err) =>
      this.logger.warn(`stdin error: ${err.message}`),
    );
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.failCurrent(new Error('Octave worker stopping'));

    const child = this.child;
    if (!child || child.killed) {
      this.status = OctaveStatus.Stopped;
      return;
    }

    this.logger.log(`Stopping (pid ${child.pid})`);
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => {
        this.logger.warn('Did not exit in time; sending SIGKILL');
        child.kill('SIGKILL');
      }, this.config.shutdownGraceMs);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.stdin.end('exit\n');
      child.kill('SIGTERM');
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    this.start();
  }

  // === execution ===========================================================

  execute(req: TrackedRequest): void {
    if (!this.isReady || !this.child) {
      // The pool only dispatches to ready workers; guard defensively.
      req.reject(new Error(`Worker ${this.id} not ready`));
      this.onIdle();
      return;
    }

    const token = randomUUID().replace(/-/g, '');
    this.stdoutBuf = '';
    this.stderrBuf = '';
    this.current = {
      req,
      endMarker: `__OCTAVE_REQ_${token}_END__`,
      resultMarker: `__OCTAVE_REQ_${token}_RESULT__`,
      classMarker: `__OCTAVE_REQ_${token}_CLASS__`,
      dispatchedAt: Date.now(),
      timer: setTimeout(() => this.onTimeout(), this.config.requestTimeoutMs),
    };
    this.child.stdin.write(this.wrap(token, req.code));
  }

  /**
   * Wrap user code so that:
   *  - errors are caught rather than aborting the stdin stream (status on stderr);
   *  - the evaluated value (`ans`) is JSON-encoded and emitted for structured
   *    results — `ans` is cleared first so a stale value from a prior request is
   *    never mis-reported;
   *  - a completion sentinel is always printed last with an ok/fail status.
   */
  private wrap(token: string, code: string): string {
    return [
      'clear ans;',
      'try',
      code,
      '__octrest_ok__ = true;',
      'catch __octrest_err__',
      'fprintf(2, "%s\\n", __octrest_err__.message);',
      '__octrest_ok__ = false;',
      'end_try_catch',
      'if exist("ans", "var")',
      '  try',
      '    __octrest_json__ = jsonencode(ans);',
      '  catch',
      '    __octrest_json__ = "";',
      '  end_try_catch',
      '  __octrest_class__ = class(ans);',
      'else',
      '  __octrest_json__ = "";',
      '  __octrest_class__ = "";',
      'end',
      `printf("__OCTAVE_REQ_${token}_RESULT__%s\\n", __octrest_json__);`,
      `printf("__OCTAVE_REQ_${token}_CLASS__%s\\n", __octrest_class__);`,
      `printf("__OCTAVE_REQ_${token}_END__:%d\\n", __octrest_ok__);`,
      '',
    ].join('\n');
  }

  private onStdout(chunk: Buffer): void {
    const exec = this.current;
    if (!exec) return; // idle chatter (e.g. init output) — ignore
    this.stdoutBuf += chunk.toString();

    const idx = this.stdoutBuf.indexOf(exec.endMarker);
    if (idx === -1) return;
    // The status digit may lag the marker across chunks; wait for it.
    const tail = this.stdoutBuf.slice(idx + exec.endMarker.length);
    const m = tail.match(/^:([01])\r?\n/);
    if (!m) return;

    const response: OctaveResponse = {
      requestId: exec.req.id,
      ok: m[1] === '1',
      durationMs: Date.now() - exec.dispatchedAt,
      stderr: this.stderrBuf.replace(/\r?\n$/, ''),
      ...this.parseBody(this.stdoutBuf.slice(0, idx), exec),
    };

    clearTimeout(exec.timer);
    this.current = null;
    exec.req.resolve(response);
    this.onIdle();
  }

  /**
   * Split the text before the end sentinel into user stdout, the JSON-encoded
   * result, and its class. Falls back to treating the whole body as stdout if
   * the result markers are absent (defensive).
   */
  private parseBody(
    body: string,
    exec: Execution,
  ): { stdout: string; result?: unknown; resultClass?: string } {
    const rIdx = body.indexOf(exec.resultMarker);
    const cIdx = body.indexOf(exec.classMarker);
    if (rIdx === -1 || cIdx === -1 || cIdx < rIdx) {
      return { stdout: body.replace(/\r?\n$/, '') };
    }

    const stdout = body.slice(0, rIdx).replace(/\r?\n$/, '');
    const json = body
      .slice(rIdx + exec.resultMarker.length, cIdx)
      .replace(/\r?\n$/, '');
    const resultClass =
      body.slice(cIdx + exec.classMarker.length).replace(/\r?\n$/, '') ||
      undefined;

    let result: unknown;
    if (json !== '') {
      try {
        result = JSON.parse(json);
      } catch {
        result = undefined;
      }
    }
    return { stdout, result, resultClass };
  }

  private onStderr(chunk: Buffer): void {
    const text = chunk.toString();
    if (this.current) {
      this.stderrBuf += text;
    } else {
      this.logger.warn(`[octave] ${text.trimEnd()}`);
    }
  }

  /**
   * Cancel the in-flight request. There is no clean way to interrupt a running
   * Octave computation over piped stdin, so the process is killed; the crash
   * path then restarts a fresh worker. Any session workspace on it is reset.
   */
  cancel(): boolean {
    const exec = this.current;
    if (!exec) return false;
    this.logger.warn(`Cancelling in-flight request ${exec.req.id}`);
    clearTimeout(exec.timer);
    this.current = null;
    exec.req.reject(new RequestCancelledError(exec.req.id));
    this.child?.kill('SIGKILL');
    return true;
  }

  private onTimeout(): void {
    const exec = this.current;
    if (!exec) return;
    this.logger.error(
      `Request ${exec.req.id} timed out after ${this.config.requestTimeoutMs}ms; ` +
        'restarting (interpreter may be wedged)',
    );
    this.current = null;
    exec.req.reject(new Error('Octave request timed out'));
    // Force a crash-path restart: SIGKILL -> exit handler -> scheduleRestart.
    this.child?.kill('SIGKILL');
  }

  private failCurrent(err: Error): void {
    const exec = this.current;
    if (!exec) return;
    clearTimeout(exec.timer);
    this.current = null;
    exec.req.reject(err);
  }

  // === restart policy ======================================================

  private scheduleRestart(): void {
    if (!this.config.autoRestart) {
      this.logger.error('Auto-restart disabled; worker stays down');
      return;
    }
    if (this.restartAttempts >= this.config.maxRestartAttempts) {
      this.logger.error(
        `Giving up after ${this.restartAttempts} restart attempts`,
      );
      return;
    }
    const delay = Math.min(
      this.config.restartBaseDelayMs * 2 ** this.restartAttempts,
      this.config.restartMaxDelayMs,
    );
    this.restartAttempts += 1;
    this.logger.warn(
      `Restarting in ${delay}ms (attempt ${this.restartAttempts}/${this.config.maxRestartAttempts})`,
    );
    this.restartTimer = setTimeout(() => this.start(), delay);
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  private clearStableTimer(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = undefined;
  }
}
