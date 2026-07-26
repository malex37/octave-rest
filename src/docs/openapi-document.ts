/**
 * Hand-maintained OpenAPI document for octave-rest, covering both the REST
 * API and the socket.io gateway.
 *
 * OpenAPI has no primitive for websockets/socket.io (that's AsyncAPI's job),
 * so the gateway is documented under the `x-websocket-gateway` vendor
 * extension instead of `paths` -- its events reuse the same
 * `components.schemas` entries as the REST endpoints they mirror, since the
 * REST and websocket surfaces call the same OctaveService methods and
 * return the same shapes.
 *
 * There's no decorator-driven generator (e.g. @nestjs/swagger) wired up:
 * this API is 4 REST routes plus 3 gateway events, small enough that a
 * plain object is easier to keep accurate than introducing a codegen
 * pipeline that still couldn't cover the websocket half anyway.
 */
export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'octave-rest',
      version: '0.0.1',
      description:
        'REST and WebSocket API fronting a pooled GNU Octave interpreter. ' +
        'The same requests can be made over HTTP (see `paths`) or over the ' +
        'socket.io gateway (see the `x-websocket-gateway` extension below) ' +
        '-- both call the same underlying OctaveService.',
    },
    paths: {
      '/': {
        get: {
          summary: 'Health/greeting endpoint',
          operationId: 'getHello',
          responses: {
            '200': {
              description: 'OK',
              content: { 'text/plain': { schema: { type: 'string' } } },
            },
          },
        },
      },
      '/octave/eval': {
        post: {
          summary: 'Evaluate code in Octave',
          description:
            'Idempotent when a request id is supplied (via body `requestId` or ' +
            'the `Idempotency-Key` header): repeat calls with the same id return ' +
            'the original response instead of re-executing.',
          operationId: 'evalCode',
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              description: 'Alternative to body.requestId.',
              schema: { type: 'string' },
            },
            {
              name: 'X-Octave-Session',
              in: 'header',
              required: false,
              description: 'Alternative to body.session.',
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EvalRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Evaluation completed (see `ok` for success/failure)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OctaveResponse' },
                },
              },
            },
            '400': {
              description: '`code` missing or not a string',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '409': {
              description: 'Request was cancelled before it could complete',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/octave/cancel/{requestId}': {
        post: {
          summary: 'Cancel a pending/in-flight request',
          operationId: 'cancelRequest',
          parameters: [
            {
              name: 'requestId',
              in: 'path',
              required: true,
              schema: { type: 'string' },
            },
          ],
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CancelResponse' },
                },
              },
            },
          },
        },
      },
      '/octave/status': {
        get: {
          summary: 'Current pool/worker state',
          operationId: 'getStatus',
          responses: {
            '200': {
              description: 'OK',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OctaveState' },
                },
              },
            },
          },
        },
      },
      '/octave/restart': {
        post: {
          summary: 'Restart the Octave worker pool',
          operationId: 'restartPool',
          responses: {
            '202': {
              description: 'Restart accepted; body reflects state once restarted',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OctaveState' },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        EvalRequest: {
          type: 'object',
          required: ['code'],
          properties: {
            code: { type: 'string', description: 'Octave code to evaluate.' },
            requestId: {
              type: 'string',
              description: 'Optional idempotency key; may also be sent as the Idempotency-Key header.',
            },
            session: {
              type: 'string',
              description: 'Optional session key pinning this request to a worker (persistent workspace).',
            },
          },
        },
        OctaveResponse: {
          type: 'object',
          required: ['requestId', 'ok', 'stdout', 'stderr', 'durationMs'],
          properties: {
            requestId: { type: 'string' },
            ok: { type: 'boolean', description: 'True when the code ran without raising an Octave error.' },
            result: {
              description:
                "The evaluated value (Octave's `ans`) decoded from JSON, present when the code produced a value.",
            },
            resultClass: {
              type: 'string',
              nullable: true,
              description: "Octave class of the result, e.g. 'double', 'char', 'struct', 'cell'.",
            },
            stdout: { type: 'string', description: 'Everything Octave wrote to stdout for this request.' },
            stderr: { type: 'string', description: 'Error message / warnings Octave wrote to stderr for this request.' },
            durationMs: { type: 'number', description: 'Wall-clock time from dispatch to completion.' },
          },
        },
        CancelResponse: {
          type: 'object',
          required: ['requestId', 'cancelled'],
          properties: {
            requestId: { type: 'string' },
            cancelled: { type: 'boolean' },
          },
        },
        OctaveWorkerState: {
          type: 'object',
          required: ['id', 'status'],
          properties: {
            id: { type: 'integer' },
            status: {
              type: 'string',
              enum: ['stopped', 'starting', 'running', 'crashed'],
            },
            pid: { type: 'integer', nullable: true },
            startedAt: { type: 'string', format: 'date-time', nullable: true },
            inFlight: {
              type: 'string',
              nullable: true,
              description: 'Id of the request this worker is currently executing, if any.',
            },
          },
        },
        OctaveState: {
          type: 'object',
          required: ['poolSize', 'queued', 'sessions', 'workers'],
          properties: {
            poolSize: { type: 'integer' },
            queued: { type: 'integer', description: 'Requests waiting for a free worker.' },
            sessions: { type: 'integer', description: 'Number of active session -> worker bindings.' },
            workers: {
              type: 'array',
              items: { $ref: '#/components/schemas/OctaveWorkerState' },
            },
          },
        },
        ErrorResponse: {
          type: 'object',
          properties: {
            statusCode: { type: 'integer' },
            message: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
            error: { type: 'string' },
          },
        },
      },
    },
    'x-websocket-gateway': {
      description:
        'socket.io gateway exposing the same operations as the REST API over a ' +
        'persistent connection, with request/ack semantics. Not representable ' +
        'under `paths` (OpenAPI has no websocket primitives), so it is documented ' +
        'here instead; each event reuses the REST schemas above.',
      url: '/socket.io/',
      namespace: '/',
      protocol: 'socket.io',
      cors: { origin: '*' },
      events: {
        'octave:eval': {
          direction: 'client-to-server',
          description:
            "Evaluate code in Octave. Same semantics as POST /octave/eval, including idempotency by requestId.",
          payload: { $ref: '#/components/schemas/EvalRequest' },
          ack: { $ref: '#/components/schemas/OctaveResponse' },
        },
        'octave:cancel': {
          direction: 'client-to-server',
          description: 'Cancel a pending/in-flight request by id. Same semantics as POST /octave/cancel/{requestId}.',
          payload: {
            type: 'object',
            required: ['requestId'],
            properties: { requestId: { type: 'string' } },
          },
          ack: { $ref: '#/components/schemas/CancelResponse' },
        },
        'octave:status': {
          direction: 'client-to-server',
          description: 'Get current pool/worker state. Same semantics as GET /octave/status.',
          payload: null,
          ack: { $ref: '#/components/schemas/OctaveState' },
        },
      },
    },
  };
}
