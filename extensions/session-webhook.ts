/**
 * Pi extension: local webhook that sends a user message into an open session.
 *
 *   POST http://127.0.0.1:7788/sessions/<session-id>/messages
 *   Authorization: Bearer <contents of ~/.pi/agent/session-webhook/token>
 *   {"message": "CI failed on main", "deliverAs": "steer" | "followUp", "source": "ci"}
 *
 * Only "message" is required. With "source", the message starts with "[webhook: <source>] ".
 *
 * Every session listens on its own Unix socket. Whichever Pi process binds the TCP port first also
 * routes requests to those sockets; the others keep retrying, so one takes over when it exits.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { access, chmod, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, type ListenOptions } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  copyToClipboard,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 7788;
const RETRY_MS = 2_000;
const SESSION_TIMEOUT_MS = 10_000;
const CLOSE_GRACE_MS = 500;
const MAX_CONNECTIONS = 100;
const MAX_BODY_BYTES = 1024 * 1024;
// macOS allows 104 bytes with the terminator, and removeIfStale() adds a 7-byte suffix.
const MAX_SOCKET_PATH_BYTES = 96;
const MESSAGE_PATH = /^\/sessions\/([^/]+)\/messages$/;
// No brackets or line breaks, so a source cannot break out of its label.
const SOURCE = /^[\w.:/@# -]{1,64}$/;

type DeliverAs = 'steer' | 'followUp';

export interface WebhookOptions {
  dir: string;
  port: number;
  retryMs?: number;
  sessionTimeoutMs?: number;
  copy?: (text: string) => Promise<void>;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function reply(res: ServerResponse, status: number, body: Record<string, unknown>) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(`${JSON.stringify(body)}\n`);
}

// Hashed to keep the path short and to keep caller-supplied IDs out of the file system.
function socketPath(dir: string, sessionId: string): string {
  const name = createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  return path.join(dir, 'sockets', `${name}.sock`);
}

/** Read the shared token, creating it atomically so concurrent Pi processes agree on one. */
async function loadToken(dir: string): Promise<string> {
  const file = path.join(dir, 'token');
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    return (await readFile(file, 'utf8')).trim();
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  await writeFile(tmp, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
  try {
    await link(tmp, file);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  } finally {
    await rm(tmp, { force: true });
  }
  return (await readFile(file, 'utf8')).trim();
}

/** Public ID that lets /webhook tell whether the port belongs to this Pi setup or another one. */
function setupId(token: string): string {
  return createHash('sha256').update(`setup:${token}`).digest('hex').slice(0, 16);
}

function authorized(req: IncomingMessage, token: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return (
    token.length > 0 &&
    timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${token}`))
  );
}

/** Returns undefined when the body is too large. */
async function readBody(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks).toString('utf8') : undefined;
}

/** Bind the server. Returns false if the address is taken. */
function listen(server: Server, options: ListenOptions): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const onError = (error: unknown) =>
      errorCode(error) === 'EADDRINUSE' ? resolve(false) : reject(error);
    server.once('error', onError);
    server.listen(options, () => {
      server.off('error', onError);
      server.on('error', () => undefined);
      server.unref();
      resolve(true);
    });
  });
}

function socketIsLive(file: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(file);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      // Only these codes prove that nobody is listening.
      resolve(!['ECONNREFUSED', 'ENOENT'].includes(errorCode(error) ?? ''));
    });
  });
}

/**
 * Remove a socket file left by a crashed process. Another process may replace the file with its own
 * live socket at any moment, so move the file aside, check it again there, and put a live one back.
 */
async function removeIfStale(file: string): Promise<boolean> {
  if (await socketIsLive(file)) return false;
  const aside = `${file}.${randomBytes(3).toString('hex')}`;
  try {
    await rename(file, aside);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    throw error;
  }
  if (await socketIsLive(aside)) {
    await rename(aside, file);
    return false;
  }
  await rm(aside, { force: true });
  return true;
}

function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

function close(server: Server | undefined) {
  if (!server) return;
  server.close();
  server.closeIdleConnections();
  // Let active requests finish, but do not let a stalled client keep Pi from exiting.
  setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS).unref();
}

/** Handler for the shared TCP port: authenticate, then pass the request to the session's socket. */
function createRouter(dir: string, token: string, timeout: number) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? '').split('?')[0]!;
    if (req.method === 'GET' && pathname === '/health') {
      reply(res, 200, { id: setupId(token) });
      return;
    }
    if (!authorized(req, token)) {
      reply(res, 401, { error: 'Missing or invalid bearer token' });
      return;
    }
    const match = MESSAGE_PATH.exec(pathname);
    if (!match) {
      reply(res, 404, { error: 'Use POST /sessions/<session-id>/messages' });
      return;
    }
    if (req.method !== 'POST') {
      reply(res, 405, { error: 'Use POST' });
      return;
    }
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1]!);
    } catch {
      reply(res, 400, { error: 'Invalid session ID' });
      return;
    }

    const upstream = httpRequest(
      { socketPath: socketPath(dir, sessionId), method: 'POST', path: '/', agent: false, timeout },
      (response) => {
        if (res.headersSent) return;
        res.writeHead(response.statusCode ?? 502, {
          'content-type': 'application/json',
          connection: 'close',
        });
        response.on('error', () => res.destroy());
        response.pipe(res);
      },
    );
    upstream.on('timeout', () => {
      reply(res, 504, {
        error: 'The session did not answer, for example because Pi is suspended. The message may still arrive.',
      });
      upstream.destroy();
    });
    upstream.on('error', (error) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(errorCode(error) ?? '')) {
        reply(res, 404, { error: `Session ${sessionId} is not open in Pi` });
      } else {
        reply(res, 502, { error: 'Lost contact with the session. The message may have arrived.' });
      }
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  };
}

export function createSessionWebhook(pi: ExtensionAPI, options: WebhookOptions) {
  const {
    dir,
    port,
    retryMs = RETRY_MS,
    sessionTimeoutMs = SESSION_TIMEOUT_MS,
    copy = copyToClipboard,
  } = options;
  let stopCurrent: (() => void) | undefined;

  /**
   * sendUserMessage() returns nothing and only reports failures in the UI, so check first for the
   * states in which Pi would drop the message. Returns the reason, or undefined if it can be sent.
   */
  function whyNotReady(ctx: ExtensionContext): string | undefined {
    if (ctx.isIdle()) return ctx.model ? undefined : 'No model is selected in this session';
    // Pi queues messages while the agent runs. Busy without a signal means that it is compacting,
    // or between runs, where a message could be dropped.
    return ctx.signal ? undefined : 'Pi is compacting or between turns';
  }

  async function receive(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: ExtensionContext,
    sessionId: string,
    isStopped: () => boolean,
  ) {
    const raw = await readBody(req);
    if (raw === undefined) {
      reply(res, 413, { error: 'Body is larger than 1 MB' });
      return;
    }
    let body: { message?: unknown; deliverAs?: unknown; source?: unknown } | null;
    try {
      body = JSON.parse(raw);
    } catch {
      reply(res, 400, { error: 'Body must be JSON' });
      return;
    }
    const message = body?.message;
    const deliverAs: unknown = body?.deliverAs ?? ('steer' satisfies DeliverAs);
    if (typeof message !== 'string' || !message.trim()) {
      reply(res, 400, { error: '"message" must be a non-empty string' });
      return;
    }
    if (deliverAs !== 'steer' && deliverAs !== 'followUp') {
      reply(res, 400, { error: '"deliverAs" must be "steer" or "followUp"' });
      return;
    }
    const source = body?.source;
    if (source !== undefined && (typeof source !== 'string' || !source.trim() || !SOURCE.test(source))) {
      reply(res, 400, {
        error: '"source" must be 1-64 letters, digits, spaces or any of . _ : / @ # -',
      });
      return;
    }
    const text = source === undefined ? message : `[webhook: ${source.trim()}] ${message}`;
    const problem = isStopped() ? 'The session is closing' : whyNotReady(ctx);
    if (problem) {
      reply(res, 503, { error: `${problem}. Nothing was sent; try again later.` });
      return;
    }
    pi.sendUserMessage(text, { deliverAs });
    reply(res, 202, { sessionId, status: 'submitted', deliverAs });
  }

  function start(ctx: ExtensionContext) {
    const sessionId = ctx.sessionManager.getSessionId();
    const file = socketPath(dir, sessionId);
    let stopped = false;
    let binding = false;
    let warned = false;
    let token: string | undefined;
    let sessionServer: Server | undefined;
    let router: Server | undefined;

    async function bind() {
      if (binding || stopped) return;
      binding = true;
      try {
        // Another process that checks for a stale socket can briefly move this one. Rebind if it is gone.
        if (sessionServer && !(await exists(file))) {
          close(sessionServer);
          sessionServer = undefined;
        }
        if (sessionServer && router) return;
        if (token === undefined) {
          if (Buffer.byteLength(file) > MAX_SOCKET_PATH_BYTES) {
            throw new Error(`the path to Pi's agent directory is too long for a Unix socket: ${file}`);
          }
          await mkdir(path.join(dir, 'sockets'), { recursive: true, mode: 0o700 });
          // The sockets have no token check of their own, so keep other users out of the directory.
          await chmod(dir, 0o700);
          token = await loadToken(dir);
        }
        if (!sessionServer && !stopped) {
          const server = createServer((req, res) => {
            receive(req, res, ctx, sessionId, () => stopped).catch(() =>
              reply(res, 503, { error: 'The session is closing. Nothing was sent.' }),
            );
          });
          let bound = await listen(server, { path: file });
          // A crashed process leaves its socket file behind. A live one means that the same
          // session is open in another Pi process, which keeps receiving its messages.
          if (!bound && !stopped && (await removeIfStale(file)) && !stopped) {
            bound = await listen(server, { path: file });
          }
          if (bound) sessionServer = server;
        }
        if (!router && !stopped) {
          const server = createServer(
            { headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 5_000 },
            createRouter(dir, token, sessionTimeoutMs),
          );
          server.maxConnections = MAX_CONNECTIONS;
          if (await listen(server, { host: HOST, port })) router = server;
        }
      } catch (error) {
        if (!warned && !stopped && ctx.hasUI) {
          warned = true;
          const reason = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`session-webhook: ${reason}`, 'warning');
        }
      } finally {
        binding = false;
        if (stopped) {
          close(sessionServer);
          close(router);
        }
      }
    }

    const timer = setInterval(() => void bind(), retryMs);
    timer.unref();
    stopCurrent = () => {
      stopped = true;
      clearInterval(timer);
      close(sessionServer);
      close(router);
    };
    return bind();
  }

  pi.on('session_start', async (_event, ctx) => {
    stopCurrent?.();
    stopCurrent = undefined;
    // Print and JSON runs exit when their prompt is done, so they cannot take later messages.
    if (ctx.mode !== 'tui' && ctx.mode !== 'rpc') return;
    await start(ctx);
  });

  pi.on('session_shutdown', () => {
    stopCurrent?.();
    stopCurrent = undefined;
  });

  pi.registerCommand('webhook', {
    description: 'Copy a curl command that sends a message to this session',
    handler: async (_args, ctx) => {
      const base = `http://${HOST}:${port}`;
      const tokenFile = path.join(dir, 'token');
      const ours = await Promise.all([
        fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) }).then((res) => res.json()),
        readFile(tokenFile, 'utf8'),
      ])
        .then(([health, token]) => (health as { id?: string }).id === setupId(token.trim()))
        .catch(() => false);
      if (!ours) {
        ctx.ui.notify(
          `The webhook is not available on ${base}. Another program or Pi setup may be using the port; set PI_WEBHOOK_PORT to change it.`,
          'warning',
        );
        return;
      }
      const shortFile = tokenFile.replace(`${homedir()}/`, '~/');
      const command = [
        `curl -X POST ${base}/sessions/${ctx.sessionManager.getSessionId()}/messages \\`,
        `  -H "Authorization: Bearer $(cat ${/^[\w~./-]+$/.test(shortFile) ? shortFile : `'${tokenFile}'`})" \\`,
        `  -d '{"message":"Hello from the webhook"}'`,
      ].join('\n');
      const copied = await copy(command).then(
        () => true,
        () => false,
      );
      ctx.ui.notify(
        [
          copied ? 'Copied to the clipboard:' : 'Run this in another terminal:',
          '',
          command,
          '',
          'Optional fields:',
          '  "source":"ci"            start the message with [webhook: ci]',
          '  "deliverAs":"followUp"   if busy, wait until the agent finishes (default: "steer")',
        ].join('\n'),
        'info',
      );
    },
  });
}

export default function sessionWebhook(pi: ExtensionAPI) {
  createSessionWebhook(pi, {
    dir: path.join(getAgentDir(), 'session-webhook'),
    port: Number(process.env.PI_WEBHOOK_PORT) || DEFAULT_PORT,
  });
}
