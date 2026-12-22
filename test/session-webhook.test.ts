import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { createSessionWebhook } from '../extensions/session-webhook';

let dir: string;
let port: number;
let open: Array<{ stop: () => Promise<void> }>;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const result = (server.address() as AddressInfo).port;
  await new Promise((resolve) => server.close(resolve));
  return result;
}

async function openSession(id: string, { mode = 'tui', setupDir = dir } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const sent: Array<{ text: string; deliverAs: string }> = [];
  const copied: string[] = [];
  const state = {
    idle: true,
    model: {} as object | undefined,
    signal: undefined as AbortSignal | undefined,
  };
  let command: (args: string, ctx: any) => Promise<void>;
  const ctx = {
    mode,
    hasUI: true,
    isIdle: () => state.idle,
    get model() {
      return state.model;
    },
    get signal() {
      return state.signal;
    },
    sessionManager: { getSessionId: () => id },
    ui: { notify: vi.fn() },
  };
  const pi = {
    on: (event: string, handler: any) => handlers.set(event, handler),
    registerCommand: (_name: string, definition: any) => (command = definition.handler),
    sendUserMessage(text: string, options: { deliverAs: string }) {
      sent.push({ text, deliverAs: options.deliverAs });
    },
  };
  createSessionWebhook(pi as any, {
    dir: setupDir,
    port,
    retryMs: 20,
    sessionTimeoutMs: 100,
    copy: async (text) => void copied.push(text),
  });
  await handlers.get('session_start')!({}, ctx);
  const session = {
    sent,
    copied,
    state,
    notify: ctx.ui.notify,
    startRun() {
      state.idle = false;
      state.signal = new AbortController().signal;
    },
    webhookCommand: () => command('', ctx),
    stop: async () => handlers.get('session_shutdown')!({}, ctx),
  };
  open.push(session);
  return session;
}

async function post(id: string, body: unknown, token?: string) {
  const bearer = token ?? (await readFile(path.join(dir, 'token'), 'utf8')).trim();
  return fetch(`http://127.0.0.1:${port}/sessions/${id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}` },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('session webhook', () => {
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'wh-'));
    port = await freePort();
    open = [];
  });

  afterEach(async () => {
    for (const session of open) await session.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test('routes each message to the session named in the URL', async () => {
    const a = await openSession('a');
    const b = await openSession('b');
    b.startRun();

    const toB = await post('b', { message: 'hi b', deliverAs: 'followUp' });
    expect(toB.status).toBe(202);
    expect(await toB.json()).toEqual({ sessionId: 'b', status: 'submitted', deliverAs: 'followUp' });
    expect((await post('a', { message: 'hi a' })).status).toBe(202);

    expect(a.sent).toEqual([{ text: 'hi a', deliverAs: 'steer' }]);
    expect(b.sent).toEqual([{ text: 'hi b', deliverAs: 'followUp' }]);
  });

  test('another session takes over the port when its owner exits', async () => {
    const a = await openSession('a');
    const b = await openSession('b');
    await a.stop();

    await vi.waitFor(async () => expect((await post('b', { message: 'hi' })).status).toBe(202));
    expect(b.sent).toHaveLength(1);
    expect((await post('a', { message: 'hi' })).status).toBe(404);
  });

  test('rejects a wrong token and keeps the token file private', async () => {
    const a = await openSession('a');
    expect((await post('a', { message: 'hi' }, 'wrong')).status).toBe(401);
    expect(a.sent).toEqual([]);
    expect((await stat(path.join(dir, 'token'))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  test('rejects invalid bodies', async () => {
    const a = await openSession('a');
    for (const body of ['nope', 'null', {}, { message: ' ' }, { message: 'x', deliverAs: 'now' }]) {
      expect((await post('a', body)).status).toBe(400);
    }
    expect((await post('a', { message: 'x'.repeat(1024 * 1024) })).status).toBe(413);
    expect(a.sent).toEqual([]);
  });

  test('labels the message only when a source is given', async () => {
    const a = await openSession('a');
    expect((await post('a', { message: 'build failed', source: 'ci' })).status).toBe(202);
    expect((await post('a', { message: 'plain' })).status).toBe(202);
    for (const source of ['', ' ', 'a] b', 'a\nb', 'x'.repeat(65), 5, null]) {
      expect((await post('a', { message: 'hi', source })).status).toBe(400);
    }
    expect(a.sent.map((entry) => entry.text)).toEqual(['[webhook: ci] build failed', 'plain']);
  });

  test('sends nothing in states where Pi would drop the message', async () => {
    const a = await openSession('a');
    a.state.model = undefined;
    expect((await post('a', { message: 'no model' })).status).toBe(503);
    a.state.model = {};

    a.state.idle = false; // busy without a run: /compact
    expect((await post('a', { message: 'compacting' })).status).toBe(503);
    expect(a.sent).toEqual([]);

    a.state.idle = true;
    expect((await post('a', { message: 'ok' })).status).toBe(202);
    expect(a.sent).toHaveLength(1);
  });

  test('answers 504 when the session process does not respond', async () => {
    const a = await openSession('a');
    await a.stop();
    await openSession('b');
    const { createHash } = await import('node:crypto');
    const name = createHash('sha256').update('a').digest('hex').slice(0, 16);
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(path.join(dir, 'sockets', `${name}.sock`), resolve));
    try {
      await vi.waitFor(async () => expect((await post('a', { message: 'hi' })).status).toBe(504));
    } finally {
      silent.close();
    }
  });

  test('processes that recover a crashed session at once leave one reachable owner', async () => {
    const seed = await openSession('seed');
    const file = path.join(dir, 'sockets', (await readdir(path.join(dir, 'sockets')))[0]!);
    for (let round = 0; round < 10; round++) {
      await seed.stop();
      for (const session of open) await session.stop();
      // A process that is killed while listening leaves its socket file behind.
      const script = `require('net').createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, 'SIGKILL'))`;
      spawnSync(process.execPath, ['-e', script]);
      expect((await stat(file)).isSocket()).toBe(true);

      const owners = await Promise.all([1, 2, 3].map(() => openSession('seed')));
      await vi.waitFor(async () => expect((await post('seed', { message: 'one' })).status).toBe(202));
      expect((await post('seed', { message: 'two' })).status).toBe(202);
      expect(owners.flatMap((owner) => owner.sent)).toHaveLength(2);
      expect(owners.filter((owner) => owner.sent.length > 0)).toHaveLength(1);
    }
  });

  test('rebinds when another process removes its socket', async () => {
    await openSession('a');
    const [socket] = await readdir(path.join(dir, 'sockets'));
    await rm(path.join(dir, 'sockets', socket!));
    await vi.waitFor(async () => expect((await post('a', { message: 'hi' })).status).toBe(202));
  });

  test('a stalled client does not hold connections open after shutdown', async () => {
    const a = await openSession('a');
    const client = connect(port, '127.0.0.1');
    client.on('error', () => undefined);
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    client.write('POST /sessions/a/messages HTTP/1.1\r\n');
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    client.resume();
    await a.stop();
    await closed;
  });

  test('/webhook copies a command that works', async () => {
    const a = await openSession('a');
    await a.webhookCommand();
    const { execFile } = await import('node:child_process');
    await new Promise<void>((resolve, reject) =>
      execFile('sh', ['-c', a.copied[0]!], (error) => (error ? reject(error) : resolve())),
    );
    expect(a.sent.map((entry) => entry.text)).toEqual(['Hello from the webhook']);
  });

  test('/webhook warns when the port belongs to another Pi setup', async () => {
    await openSession('a');
    const setupDir = await mkdtemp(path.join(tmpdir(), 'wh-'));
    try {
      await writeFile(path.join(setupDir, 'token'), 'other\n');
      const b = await openSession('b', { setupDir });
      await b.webhookCommand();
      expect(b.copied).toEqual([]);
      expect(b.notify).toHaveBeenCalledWith(expect.stringContaining('PI_WEBHOOK_PORT'), 'warning');
    } finally {
      await rm(setupDir, { recursive: true, force: true });
    }
  });

  test('one-shot runs are not reachable', async () => {
    await openSession('a');
    await openSession('once', { mode: 'print' });
    expect((await post('once', { message: 'hi' })).status).toBe(404);
  });
});
