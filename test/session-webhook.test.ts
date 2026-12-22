import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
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

async function openSession(id: string, { mode = 'tui', idle = true, accepts = true } = {}) {
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const sent: Array<{ text: string; deliverAs: string }> = [];
  const ctx = {
    mode,
    hasUI: true,
    isIdle: () => idle,
    sessionManager: { getSessionId: () => id },
    ui: { notify: vi.fn() },
  };
  const pi = {
    on: (event: string, handler: any) => handlers.set(event, handler),
    registerCommand: () => undefined,
    sendUserMessage(text: string, options: { deliverAs: string }) {
      if (!accepts) return;
      sent.push({ text, deliverAs: options.deliverAs });
      handlers.get('input')!({ source: 'extension', text }, ctx);
    },
  };
  createSessionWebhook(pi as any, { dir, port, retryMs: 20, acceptTimeoutMs: 100 });
  await handlers.get('session_start')!({}, ctx);
  const session = {
    sent,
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
    const b = await openSession('b', { idle: false });

    const toB = await post('b', { message: 'hi b', deliverAs: 'followUp' });
    expect(toB.status).toBe(202);
    expect(await toB.json()).toEqual({ sessionId: 'b', status: 'queued', deliverAs: 'followUp' });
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

  test('does not report success when Pi drops the message', async () => {
    await openSession('a', { accepts: false });
    expect((await post('a', { message: 'hi' })).status).toBe(503);
  });

  test('one-shot runs are not reachable', async () => {
    await openSession('a');
    await openSession('once', { mode: 'print' });
    expect((await post('once', { message: 'hi' })).status).toBe(404);
  });
});
