/** Raised on a request's promise when it is cancelled by the caller. */
export class RequestCancelledError extends Error {
  constructor(requestId: string) {
    super(`Octave request ${requestId} was cancelled`);
    this.name = 'RequestCancelledError';
  }
}
