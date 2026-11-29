// charla server: a small HTTP + WebSocket server that listens on localhost only by default.
//
//   GET  /                              the call page (public/index.html), opened as /?id=<id>
//   GET  /health                        {ok:true}, no auth
//   POST /api/charla        [token]     {questions: string[]}          -> 201 {id, url}
//   GET  /api/charla/:id                                               -> full state (see view() in store.mjs)
//   GET  /api/charla/:id/wait?since=N   [token]  long-poll (max ~50 s): returns the state when the call hangs up
//                                       or a new written answer arrives (noticeMark > since); otherwise {keepWaiting:true}
//   POST /api/charla/:id/written        {index, text, batch?}          -> written answer typed on the page
//   POST /api/charla/:id/batch  [token] {questions: string[]}          -> adds a new active batch (409 during a call)
//   WS   /ws?id=<id>                    the call: PCM16 mono in at 16 kHz, Gemini's voice out at 24 kHz, JSON events
//
// [token] = "Authorization: Bearer <token>". The other routes are for the page: they need the charla id
// (96 random bits) and, for POST and WS, a same-origin request. Every request must use an allowed Host header.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { acceptWebSocket, rejectUpgrade, OPEN } from './ws.mjs';
import { Store, newQuestions, validId, view } from './store.mjs';
import { CallError, CallSession } from './session.mjs';

export const MS_WAIT_MAX = 50_000;
const MAX_BODY = 64 * 1024;
const PAGE = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html');

function sameToken(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function validQuestions(body) {
  const q = body && body.questions;
  if (!Array.isArray(q) || q.length < 1 || q.length > 50) return null;
  const out = [];
  for (const item of q) {
    if (typeof item !== 'string') return null;
    const t = item.trim();
    if (t.length < 1 || t.length > 1000) return null;
    out.push(t);
  }
  return out;
}

export function geminiKey(env) {
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    const v = env[name]?.trim();
    if (v) return v;
  }
  return null;
}

/**
 * opts: dataDir, token, host ('127.0.0.1'), port (4545), env (process.env), publicUrl, allowedHosts [],
 * connect (Gemini adapter, for tests), times, waitMaxMs, page (path to the HTML).
 */
export function createCharlaServer(opts) {
  const env = opts.env ?? process.env;
  const store = new Store(opts.dataDir);
  const calls = new Map();
  const sockets = new Set();
  const waitMax = opts.waitMaxMs ?? MS_WAIT_MAX;
  let port = opts.port ?? 4545;
  const host = opts.host ?? '127.0.0.1';

  const allowedHosts = () => {
    const set = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
    for (const h of opts.allowedHosts ?? []) if (h) set.add(h.toLowerCase());
    if (opts.publicUrl) set.add(new URL(opts.publicUrl).host.toLowerCase());
    return set;
  };
  const publicUrl = () => (opts.publicUrl || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const hostOk = (req) => allowedHosts().has(String(req.headers.host || '').toLowerCase());
  const originOk = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true; // not a browser cross-site request
    try {
      return allowedHosts().has(new URL(origin).host.toLowerCase());
    } catch {
      return false;
    }
  };
  const authed = (req) => {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') && sameToken(h.slice(7).trim(), opts.token);
  };

  const send = (res, code, obj, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(obj === undefined ? '' : JSON.stringify(obj));
  };

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0;
      const parts = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error('too_large'));
          req.destroy();
        } else parts.push(c);
      });
      req.on('end', () => {
        try {
          resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : null);
        } catch {
          reject(new Error('bad_json'));
        }
      });
      req.on('error', reject);
    });

  async function handle(req, res) {
    if (!hostOk(req)) return send(res, 421, { error: 'host_not_allowed' });
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const method = req.method;

    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = await readFile(opts.page ?? PAGE);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
      });
      return res.end(html);
    }
    if (method === 'GET' && path === '/health') return send(res, 200, { ok: true });

    if (method === 'POST' && path === '/api/charla') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      const questions = validQuestions(await readBody(req).catch(() => null));
      if (!questions) return send(res, 400, { error: 'invalid_questions' });
      const charla = await store.create(questions);
      return send(res, 201, { id: charla.id, url: `${publicUrl()}/?id=${charla.id}` });
    }

    const m = /^\/api\/charla\/([^/]+)(?:\/(wait|written|batch))?$/.exec(path);
    if (!m) return send(res, 404, { error: 'not_found' });
    const id = decodeURIComponent(m[1]);
    const action = m[2] ?? '';
    if (!validId(id)) return send(res, 404, { error: 'unknown_session' });

    if (method === 'GET' && action === '') {
      const charla = await store.read(id);
      return charla ? send(res, 200, view(charla)) : send(res, 404, { error: 'unknown_session' });
    }

    if (method === 'GET' && action === 'wait') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      const since = Number(url.searchParams.get('since') ?? 0);
      if (!Number.isInteger(since) || since < 0) return send(res, 400, { error: 'invalid_since' });
      const first = await store.read(id);
      if (!first) return send(res, 404, { error: 'unknown_session' });
      if (first.noticeMark > since) return send(res, 200, view(first));
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          store.changes.off(id, onChange);
          req.off('close', done);
          resolve();
        };
        const onChange = (c) => {
          if (c.noticeMark > since) done();
        };
        const timer = setTimeout(done, waitMax);
        store.changes.on(id, onChange);
        req.on('close', done);
      });
      const now = await store.read(id);
      if (!now) return send(res, 404, { error: 'unknown_session' });
      if (now.noticeMark <= since) return send(res, 200, { keepWaiting: true, noticeMark: now.noticeMark });
      return send(res, 200, view(now));
    }

    if (method === 'POST' && action === 'written') {
      if (!authed(req) && !originOk(req)) return send(res, 403, { error: 'origin_not_allowed' });
      const body = await readBody(req).catch(() => null);
      const index = body?.index;
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const batch = body?.batch;
      if (!Number.isInteger(index) || index < 1 || !text || text.length > 10_000 || (batch !== undefined && (!Number.isInteger(batch) || batch < 1))) {
        return send(res, 400, { error: 'invalid_written_answer' });
      }
      let outOfRange = false;
      const charla = await store.mutate(id, (c) => {
        const q = c.batches[(batch ?? c.batches.length) - 1]?.questions[index - 1];
        if (!q) {
          outOfRange = true;
          return undefined;
        }
        q.written = text;
        q.state = 'answered';
        return 'notice';
      });
      if (!charla) return send(res, 404, { error: 'unknown_session' });
      if (outOfRange) return send(res, 400, { error: 'index_out_of_range' });
      return send(res, 200, view(charla));
    }

    if (method === 'POST' && action === 'batch') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      const questions = validQuestions(await readBody(req).catch(() => null));
      if (!questions) return send(res, 400, { error: 'invalid_questions' });
      if (calls.has(id)) return send(res, 409, { error: 'call_in_progress' });
      const charla = await store.mutate(id, (c) => {
        c.batches.push({ created: new Date().toISOString(), questions: newQuestions(questions) });
        c.state = 'waiting';
        c.closeReason = null;
      });
      return charla ? send(res, 201, view(charla)) : send(res, 404, { error: 'unknown_session' });
    }

    return send(res, 405, { error: 'method_not_allowed' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
    if (!hostOk(req)) return rejectUpgrade(socket, 421, 'Misdirected Request');
    if (!originOk(req)) return rejectUpgrade(socket, 403, 'Forbidden');
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const sendJson = (m) => ws.send(JSON.stringify(m));
    const reject = (code) => {
      sendJson({ type: 'error', code });
      ws.close(4000, code);
    };
    const id = url.searchParams.get('id') ?? '';
    if (!validId(id)) return reject('unknown_session');
    const key = geminiKey(env);
    if (!key) return reject('no_api_key');
    if (calls.has(id)) return reject('call_in_progress');
    const session = new CallSession({
      store,
      id,
      key,
      connect: opts.connect,
      times: opts.times,
      gemini: {
        url: env.CHARLA_GEMINI_URL?.trim() || undefined,
        model: env.CHARLA_MODEL?.trim() || undefined,
        voice: env.CHARLA_VOICE?.trim() || undefined,
        extraInstructions: env.CHARLA_EXTRA_INSTRUCTIONS?.trim() || '',
      },
      client: {
        sendJson,
        sendAudio: (pcm) => {
          if (ws.readyState === OPEN) ws.send(pcm);
        },
        close: () => ws.close(1000, 'end'),
      },
    });
    calls.set(id, session);
    session.finished.then(() => calls.delete(id));
    ws.on('message', (data, binary) => (binary ? session.receiveAudio(data) : session.receiveMessage(data)));
    ws.on('close', () => void session.close('browser_closed'));
    session.start().catch(async (error) => {
      if (error instanceof CallError) {
        session.discard();
        return reject(error.code);
      }
      await session.close('internal_error');
    });
  });

  return {
    server,
    store,
    get port() {
      return port;
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          port = server.address().port;
          resolve(port);
        });
      });
    },
    async close() {
      await Promise.all([...calls.values()].map((s) => s.close('server_stopped')));
      await new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
      });
    },
  };
}
