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
import { chmod, link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

const SERVICE = 'pi-session-webhook';
const HOST = '127.0.0.1';
const DEFAULT_PORT = 7788;
const RETRY_MS = 2_000;
const ACCEPT_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 1024 * 1024;
const MESSAGE_PATH = /^\/sessions\/([^/]+)\/messages$/;
// No brackets or line breaks, so a source cannot break out of its label.
const SOURCE = /^[\w.:/@# -]{1,64}$/;

type DeliverAs = 'steer' | 'followUp';

export interface WebhookOptions {
  dir: string;
  port: number;
  retryMs?: number;
  acceptTimeoutMs?: number;
}

function defaultOptions(): WebhookOptions {
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent');
  return {
    dir: path.join(agentDir, 'session-webhook'),
    port: Number(process.env.PI_WEBHOOK_PORT) || DEFAULT_PORT,
  };
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function reply(res: ServerResponse, status: number, body: Record<string, unknown>) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
  res.end(`${JSON.stringify(body)}\n`);
}

// Hashed because Unix socket paths are limited to about 104 bytes on macOS.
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

function close(server: Server | undefined) {
  server?.close();
  server?.closeIdleConnections();
}

/** Handler for the shared TCP port: authenticate, then pass the request to the session's socket. */
function createRouter(dir: string, token: string) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? '').split('?')[0]!;
    if (req.method === 'GET' && pathname === '/health') {
      reply(res, 200, { service: SERVICE });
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
      { socketPath: socketPath(dir, sessionId), method: 'POST', path: '/', agent: false },
      (response) => {
        res.writeHead(response.statusCode ?? 502, {
          'content-type': 'application/json',
          connection: 'close',
        });
        response.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(errorCode(error) ?? '')) {
        reply(res, 404, { error: `Session ${sessionId} is not open in Pi` });
      } else {
        reply(res, 502, { error: 'Lost contact with the session; delivery is unknown' });
      }
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  };
}

export function createSessionWebhook(pi: ExtensionAPI, options: WebhookOptions) {
  const { dir, port, retryMs = RETRY_MS, acceptTimeoutMs = ACCEPT_TIMEOUT_MS } = options;
  const waiting: Array<{ text: string; accept: () => void }> = [];
  let stopCurrent: (() => void) | undefined;

  /**
   * sendUserMessage() returns nothing and drops the message in some states, such as during
   * /compact. Pi's input event is the first sign that it took the message.
   */
  function send(text: string, deliverAs: DeliverAs): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const finish = (accepted: boolean) => {
        clearTimeout(timer);
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        resolve(accepted);
      };
      const entry = { text, accept: () => finish(true) };
      const timer = setTimeout(() => finish(false), acceptTimeoutMs);
      waiting.push(entry);
      try {
        pi.sendUserMessage(text, { deliverAs });
      } catch (error) {
        finish(false);
        reject(error);
      }
    });
  }

  async function receive(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: ExtensionContext,
    sessionId: string,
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
    const deliverAs = body?.deliverAs ?? 'steer';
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
    const wasIdle = ctx.isIdle();
    if (!(await send(text, deliverAs))) {
      reply(res, 503, {
        error: 'Pi did not confirm the message. The session may be compacting; check it, then retry.',
      });
      return;
    }
    reply(res, 202, { sessionId, status: wasIdle ? 'started' : 'queued', deliverAs });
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
      if (binding || stopped || (sessionServer && router)) return;
      binding = true;
      try {
        if (token === undefined) {
          await mkdir(path.join(dir, 'sockets'), { recursive: true, mode: 0o700 });
          // The sockets have no token check of their own, so keep other users out of the directory.
          await chmod(dir, 0o700);
          token = await loadToken(dir);
        }
        if (!sessionServer && !stopped) {
          const server = createServer((req, res) => {
            receive(req, res, ctx, sessionId).catch(() =>
              reply(res, 503, { error: 'The session closed or could not take the message' }),
            );
          });
          let bound = await listen(server, { path: file });
          // A crashed process leaves its socket file behind. A live one means that the same
          // session is open in another Pi process, which keeps receiving its messages.
          if (!bound && !(await socketIsLive(file))) {
            await rm(file, { force: true });
            bound = await listen(server, { path: file });
          }
          if (bound) sessionServer = server;
        }
        if (!router && !stopped) {
          const server = createServer(createRouter(dir, token));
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

  pi.on('input', (event) => {
    if (event.source === 'extension') {
      waiting.find((entry) => entry.text === event.text)?.accept();
    }
    return { action: 'continue' };
  });

  pi.registerCommand('webhook', {
    description: 'Show how to send a message to this session through the local webhook',
    handler: async (_args, ctx) => {
      const base = `http://${HOST}:${port}`;
      const healthy = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_000) })
        .then(async (res) => ((await res.json()) as { service?: string }).service === SERVICE)
        .catch(() => false);
      if (!healthy) {
        ctx.ui.notify(
          `The webhook is not answering on ${base}. Another program may be using the port; set PI_WEBHOOK_PORT to change it.`,
          'warning',
        );
        return;
      }
      ctx.ui.notify(
        [
          `curl -X POST ${base}/sessions/${ctx.sessionManager.getSessionId()}/messages \\`,
          `  -H "Authorization: Bearer $(cat '${path.join(dir, 'token')}')" \\`,
          `  -d '{"message":"Hello from the webhook"}'`,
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
  createSessionWebhook(pi, defaultOptions());
}
