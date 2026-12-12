/**
 * Harness event channel (ENG-023 D1).
 *
 * A source-agnostic seam for harnesses that PUSH their own lifecycle instead of
 * leaving Exawatt to infer it from terminal bytes. Delegation is its first
 * consumer, not its purpose: turn boundaries arrive here too, and notification,
 * permission, and compaction events are available to later work through the
 * same door.
 *
 * Shape: one loopback listener for the whole app, one opaque token per launched
 * Session. The token — not a session id, a file path, or a provider identity —
 * is what maps an inbound event back to an Exawatt Session, which is why this
 * works without Exawatt knowing anything about where a harness keeps its state.
 *
 * Every failure mode degrades to "no delegation reported", never to a broken
 * Session. The channel refusing to bind, the app quitting, a token going stale,
 * or a malformed payload all leave the harness running normally — verified: a
 * dead listener costs the harness one 2s hook timeout and nothing else.
 */
import { EventEmitter } from 'events';
import http from 'http';
import { randomBytes } from 'crypto';
import type { HarnessEvent } from './delegation-state';

/** Far above any realistic hook payload (a long child report measured ~10 KB).
 *  Exceeding it means something is wrong, so drop rather than buffer. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Normalizes one provider payload into the shared vocabulary. Supplying this
 *  per registration is what keeps the channel free of provider knowledge. */
export type HarnessEventNormalizer = (
  payload: unknown,
  at: number
) => HarnessEvent | null;

export interface ChannelRegistration {
  port: number;
  token: string;
}

/**
 * ENG-044 safety controls: a hook that DECIDES rather than reports. It answers
 * one pre-tool payload with the harness's own decision document (or null to
 * allow), and it is only ever reached on `GUARD_PATH`, so an ordinary event
 * post can never be held up by, or read as, a decision.
 */
export type HarnessGuard = (
  sessionId: string,
  payload: unknown,
  hook: HarnessGuardHook
) => Promise<Record<string, unknown> | null>;

/**
 * The hook request a guard is answering. The harness gives a guard hook a
 * few seconds and then runs the command without an answer, so a decision
 * reached after that was never applied. Only the channel knows which answer
 * it actually dispatched (BUG-364).
 */
export interface HarnessGuardHook {
  /** False once the request closed or the harness deadline passed. */
  waiting(): boolean;
  /** Audit the decision only after the channel has committed its response. */
  onDispatch(report: (sent: boolean) => void): void;
}

/** The path a safety-control hook posts to; every other path is an event. */
export const GUARD_PATH = '/guard';
/** One budget for the harness configuration and the channel's own clock. */
export const GUARD_TIMEOUT_SECONDS = 5;

/**
 * ENG-029 C4: the agent-to-agent bus is this channel's second consumer. An
 * Agent's `exawatt` command posts to `/bus/<verb>` with its Session's BUS
 * token — a separate token from the hook token, carried in the launch
 * environment so every process the Agent starts can speak for it, and never
 * accepted as an event or a guard post. The handler answers plain text the
 * calling Agent reads.
 */
const BUS_PATH_PREFIX = '/bus/';

/** Bus requests are a recipient and a message, nothing bigger. */
const MAX_BUS_BODY_BYTES = 64 * 1024;

export interface BusChannelAnswer {
  status: number;
  text: string;
}

type BusChannelHandler = (
  sessionId: string,
  verb: string,
  body: string
) => Promise<BusChannelAnswer>;

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const host = address.startsWith('::ffff:') ? address.slice(7) : address;
  return host === '127.0.0.1' || host === '::1';
}

export class HarnessEventChannel extends EventEmitter {
  private server: http.Server | null = null;
  private port = 0;
  /** token -> Exawatt session id */
  private sessions = new Map<string, string>();
  /** Exawatt session id -> token (so a relaunch can release the old one) */
  private tokens = new Map<string, string>();
  private normalizers = new Map<string, HarnessEventNormalizer>();
  private guard: HarnessGuard | null = null;
  /** bus token -> Exawatt session id, and back */
  private busSessions = new Map<string, string>();
  private busTokens = new Map<string, string>();
  private busHandler: BusChannelHandler | null = null;
  private starting: Promise<boolean> | null = null;
  private readonly now: () => number;

  constructor(options: { now?: () => number } = {}) {
    super();
    this.now = options.now ?? (() => Date.now());
  }

  /** Idempotent, and safe to call concurrently from parallel launches. */
  async start(): Promise<boolean> {
    if (this.server) return true;
    if (this.starting) return this.starting;
    this.starting = new Promise<boolean>(resolve => {
      const server = http.createServer((request, response) =>
        this.handle(request, response)
      );
      // Only a failure to BIND is fatal. A socket error on an already-listening
      // server must not null out a server that is still open, or new launches
      // would go unsubscribed while the listener leaked.
      const failedToBind = () => {
        this.server = null;
        this.starting = null;
        resolve(false);
      };
      server.once('error', failedToBind);
      // Loopback only, ephemeral port. Never keep the app alive for this.
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          this.starting = null;
          resolve(false);
          return;
        }
        this.server = server;
        this.port = address.port;
        server.off('error', failedToBind);
        // Post-bind errors are per-socket noise; log-free tolerance keeps one
        // bad client from disabling delegation for every Session.
        server.on('error', () => {});
        server.unref?.();
        this.starting = null;
        resolve(true);
      });
    });
    return this.starting;
  }

  stop(): void {
    this.server?.close();
    this.server = null;
    this.port = 0;
    this.sessions.clear();
    this.tokens.clear();
    this.normalizers.clear();
    this.busSessions.clear();
    this.busTokens.clear();
  }

  get listening(): boolean {
    return !!this.server;
  }

  /**
   * Claim a token for one Session launch. Returns null when the channel is not
   * listening, which the caller must read as "this launch reports no
   * delegation" rather than as a launch failure.
   */
  register(
    sessionId: string,
    normalize: HarnessEventNormalizer
  ): ChannelRegistration | null {
    if (!this.server) return null;
    this.release(sessionId);
    const token = randomBytes(24).toString('base64url');
    this.sessions.set(token, sessionId);
    this.tokens.set(sessionId, token);
    this.normalizers.set(token, normalize);
    return { port: this.port, token };
  }

  release(sessionId: string): void {
    const token = this.tokens.get(sessionId);
    if (!token) return;
    this.tokens.delete(sessionId);
    this.sessions.delete(token);
    this.normalizers.delete(token);
  }

  /**
   * Claim a bus token for one Session launch (ENG-029 C4). Null when the
   * channel is not listening: the Session then launches without the bus and
   * its `exawatt` command says Exawatt is unreachable.
   */
  registerBus(sessionId: string): ChannelRegistration | null {
    if (!this.server) return null;
    this.releaseBus(sessionId);
    const token = randomBytes(24).toString('base64url');
    this.busSessions.set(token, sessionId);
    this.busTokens.set(sessionId, token);
    return { port: this.port, token };
  }

  releaseBus(sessionId: string): void {
    const token = this.busTokens.get(sessionId);
    if (!token) return;
    this.busTokens.delete(sessionId);
    this.busSessions.delete(token);
  }

  /** Install the one handler bus requests are answered by. */
  setBusHandler(handler: BusChannelHandler | null): void {
    this.busHandler = handler;
  }

  /** Install the one guard safety-control hooks are answered by. */
  setGuard(guard: HarnessGuard | null): void {
    this.guard = guard;
  }

  private handle(
    request: http.IncomingMessage,
    response: http.ServerResponse
  ): void {
    // Always answer, always fast: this runs inside the harness's turn.
    // Guarded because `error` and `end` can both fire for one request — a
    // second writeHead throws ERR_HTTP_HEADERS_SENT, and an uncaught throw
    // here would take down the main process over a hook delivery.
    let answered = false;
    const done = (status: number, body: Record<string, unknown> = {}) => {
      if (answered || response.writableEnded || response.destroyed)
        return false;
      answered = true;
      try {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
        return true;
      } catch {
        return false;
      }
    };
    if (
      request.method !== 'POST' ||
      !isLoopback(request.socket.remoteAddress)
    ) {
      request.resume();
      done(404);
      return;
    }
    const header = request.headers['x-exawatt-token'];
    const token = Array.isArray(header) ? header[0] : header;
    if (request.url?.startsWith(BUS_PATH_PREFIX)) {
      this.handleBus(request, response, token);
      return;
    }
    const sessionId = token ? this.sessions.get(token) : undefined;
    const normalize = token ? this.normalizers.get(token) : undefined;
    if (!sessionId || !normalize) {
      // A token from a previous run or a released Session. The harness must
      // not care, so this is a quiet 404 rather than an error.
      request.resume();
      done(404);
      return;
    }

    let size = 0;
    const chunks: Buffer[] = [];
    let aborted = false;
    request.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        chunks.length = 0;
        this.emit('oversized', sessionId, size);
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () => done(400));
    if (request.url === GUARD_PATH) {
      // A decision, not an event: answered once the guard has judged, and
      // never emitted. Anything that goes wrong answers `{}`, which the
      // harness reads as "no decision" and proceeds with.
      // A stalled event loop can run the verdict before the socket's close
      // callback. Start the budget at the request, before body parsing.
      const deadline = this.now() + GUARD_TIMEOUT_SECONDS * 1000;
      let hookClosed = false;
      response.once('close', () => {
        if (!response.writableFinished) hookClosed = true;
      });
      let report: ((sent: boolean) => void) | undefined;
      const hook: HarnessGuardHook = {
        onDispatch: listener => {
          report = listener;
        },
        waiting: () =>
          !hookClosed &&
          !answered &&
          !response.destroyed &&
          this.now() < deadline,
      };
      request.on('end', () => {
        const guard = this.guard;
        if (aborted || !guard) return done(200);
        let payload: unknown;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          return done(200);
        }
        void guard(sessionId, payload, hook).then(
          decision => {
            const waiting = hook.waiting();
            const sent = done(200, waiting ? (decision ?? {}) : {});
            try {
              report?.(waiting && sent);
            } catch {
              // An audit sink failure cannot change a dispatched answer.
            }
          },
          () => done(200)
        );
      });
      return;
    }
    request.on('end', () => {
      done(200);
      if (aborted) return;
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // A payload we cannot parse is one event lost, not a broken Session.
        return;
      }
      let event: HarnessEvent | null;
      try {
        event = normalize(payload, this.now());
      } catch {
        // Normalizers are internal, but their input is not. A malformed event
        // must not turn a provider hook into an uncaught main-process error.
        return;
      }
      if (event) this.emit('event', sessionId, event);
    });
  }

  /** One bus request: a known bus token, a bounded text body, one answer. */
  private handleBus(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    token: string | undefined
  ): void {
    let answered = false;
    const answer = ({ status, text }: BusChannelAnswer) => {
      if (answered || response.writableEnded) return;
      answered = true;
      try {
        response.writeHead(status, {
          'content-type': 'text/plain; charset=utf-8',
        });
        response.end(text.endsWith('\n') ? text : `${text}\n`);
      } catch {
        // The caller hung up. The send itself is already logged or refused.
      }
    };
    const sessionId = token ? this.busSessions.get(token) : undefined;
    const handler = this.busHandler;
    if (!sessionId || !handler) {
      request.resume();
      answer({
        status: 403,
        text: 'This Session is not connected to the Exawatt bus. Agents launched from Exawatt can use it.',
      });
      return;
    }
    const verb = (request.url ?? '')
      .slice(BUS_PATH_PREFIX.length)
      .split('?')[0];
    let size = 0;
    const chunks: Buffer[] = [];
    let oversized = false;
    request.on('data', (chunk: Buffer) => {
      if (oversized) return;
      size += chunk.length;
      if (size > MAX_BUS_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', () =>
      answer({ status: 400, text: 'The request was cut off.' })
    );
    request.on('end', () => {
      if (oversized) {
        answer({
          status: 413,
          text: `That message is too long for the bus (over ${MAX_BUS_BODY_BYTES / 1024} KB).`,
        });
        return;
      }
      handler(sessionId, verb, Buffer.concat(chunks).toString('utf8')).then(
        answer,
        error =>
          answer({
            status: 500,
            text: `Exawatt could not handle that: ${error instanceof Error ? error.message : String(error)}`,
          })
      );
    });
  }
}

export const harnessEventChannel = new HarnessEventChannel();
