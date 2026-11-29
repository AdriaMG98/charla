// Run with: node --test test/   (Node >= 22). No network beyond 127.0.0.1, no API quota: Gemini is a double.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

import { Store } from '../lib/store.mjs';
import { createCharlaServer } from '../lib/server.mjs';
import { cleanLiteral } from '../lib/session.mjs';
import { DEFAULT_MODEL } from '../lib/gemini.mjs';
import { startFakeGemini } from './fake-gemini.mjs';
import { fakeCall } from './fake-browser.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'charla.mjs');
const TOKEN = 'test-token-123';
const TIMES = { grace: 30, graceMax: 300, noAudio: 2000, noReady: 2000 };

async function tmp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'charla-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function setup(t, { env = {}, waitMaxMs = 300 } = {}) {
  const dir = await tmp(t);
  const gemini = await startFakeGemini();
  const srv = createCharlaServer({ dataDir: join(dir, 'data'), token: TOKEN, port: 0, env: { GEMINI_API_KEY: 'fake-key', CHARLA_GEMINI_URL: gemini.url, ...env }, times: TIMES, waitMaxMs });
  await srv.listen();
  t.after(async () => {
    await srv.close();
    await gemini.close();
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const api = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, data: text ? JSON.parse(text) : null };
  };
  return { dir, gemini, srv, base, api };
}

const run = (args, env) =>
  new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, HOME: env.HOME ?? tmpdir(), ...env } }, (e, stdout, stderr) =>
      resolve({ code: e ? e.code : 0, stdout, stderr }),
    );
  });

test('store: creates, writes atomically and serializes concurrent changes', async (t) => {
  const dir = await tmp(t);
  const store = new Store(dir);
  const c = await store.create(['One?', 'Two?']);
  assert.equal((await store.read(c.id)).state, 'waiting');
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.mutate(c.id, (x) => void (x.batches[0].questions[0].literal += `${i},`))));
  const after = await store.read(c.id);
  assert.equal(after.batches[0].questions[0].literal.split(',').length, 21);
  assert.equal(after.mark, 21);
  assert.deepEqual(await readdir(dir), [`${c.id}.json`], 'no stray .tmp files');
  assert.equal((await stat(join(dir, `${c.id}.json`))).mode & 0o777, 0o600);
  assert.equal(await store.read('../etc'), null);
  assert.equal(await store.mutate('doesnotexist', () => undefined), null);
  assert.equal(cleanLiteral('  so   it\n goes '), 'so it goes');
});

test('http: token required, validation, page, host and origin checks', async (t) => {
  const { base, api } = await setup(t);
  assert.equal((await api('POST', '/api/charla', { questions: ['A?'] }, { authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await api('POST', '/api/charla', { questions: [] })).status, 400);
  assert.equal((await api('POST', '/api/charla', { questions: [1] })).status, 400);
  const created = await api('POST', '/api/charla', { questions: ['First?', 'Second?'] });
  assert.equal(created.status, 201);
  assert.match(created.data.url, new RegExp(`^${base}/\\?id=${created.data.id}$`));
  const id = created.data.id;

  // The page reads the state with just the id; wait and batch need the token.
  const plain = await fetch(`${base}/api/charla/${id}`);
  assert.equal(plain.status, 200);
  assert.equal((await plain.json()).pending.length, 2);
  assert.equal((await fetch(`${base}/api/charla/${id}/wait`)).status, 401);
  assert.equal((await fetch(`${base}/api/charla/${id}/batch`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${base}/api/charla/nope12345`)).status, 404);

  const page = await fetch(`${base}/?id=${id}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.match(await page.text(), /\/ws\?id=/);

  // DNS-rebinding guard: an unknown Host is refused.
  const rebinding = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const req = request(`${base}/health`, { headers: { host: 'evil.example:80' } }, (res) => resolve(res.statusCode));
      req.end();
    });
  });
  assert.equal(rebinding, 421);

  // A written answer from another site is refused; from the page's own origin it works.
  const foreign = await fetch(`${base}/api/charla/${id}/written`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ index: 1, text: 'x' }) });
  assert.equal(foreign.status, 403);
  const own = await fetch(`${base}/api/charla/${id}/written`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ index: 2, text: 'typed answer' }) });
  assert.equal(own.status, 200);
  const v = await own.json();
  assert.equal(v.questions[1].written, 'typed answer');
  assert.equal(v.questions[1].state, 'answered');
  assert.equal((await fetch(`${base}/api/charla/${id}/written`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 9, text: 'x' }) })).status, 400);
});

test('wait: keepWaiting on timeout, returns on a written answer, new batch resets the state', async (t) => {
  const { base, api } = await setup(t, { waitMaxMs: 150 });
  const { data } = await api('POST', '/api/charla', { questions: ['A?'] });
  const first = await api('GET', `/api/charla/${data.id}/wait`);
  assert.deepEqual(first.data, { keepWaiting: true, noticeMark: 0 });
  const waiting = api('GET', `/api/charla/${data.id}/wait?since=0`);
  await sleep(30);
  await fetch(`${base}/api/charla/${data.id}/written`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 1, text: 'hello' }) });
  const woke = await waiting;
  assert.equal(woke.data.questions[0].written, 'hello');
  const batch = await api('POST', `/api/charla/${data.id}/batch`, { questions: ['B?', 'C?'] });
  assert.equal(batch.status, 201);
  assert.equal(batch.data.activeBatch, 2);
  assert.equal(batch.data.state, 'waiting');
  assert.deepEqual(batch.data.pending.map((q) => [q.batch, q.index, q.text]), [[2, 1, 'B?'], [2, 2, 'C?']]);
});

test('call end to end: only the person\'s words are saved, as the answer to the active question', async (t) => {
  const { base, api, gemini, srv } = await setup(t, { env: { CHARLA_MODEL: 'some-live-model', CHARLA_VOICE: 'Kore' } });
  const { data } = await api('POST', '/api/charla', { questions: ['What do you want?', 'By when?', 'Anything else?'] });
  const call = await fakeCall(base, data.id, ['I want a website.', 'Next week, ideally.', 'No, that is all.']);

  assert.deepEqual(call.events[0], { type: 'ready', inHz: 16000, outHz: 24000 });
  assert.deepEqual(
    call.events.filter((e) => e.type === 'question'),
    [
      { type: 'question', index: 1, total: 3, text: 'What do you want?' },
      { type: 'question', index: 2, total: 3, text: 'By when?' },
      { type: 'question', index: 3, total: 3, text: 'Anything else?' },
    ],
  );
  assert.deepEqual(call.events.at(-1), { type: 'hungup', reason: 'hung_up_by_gemini' });
  assert.ok(call.audioBytes > 0, "the agent's voice reached the page");

  const s = gemini.sessions[0];
  assert.match(s.url, /\?key=fake-key$/);
  assert.equal(s.setup.model, 'models/some-live-model');
  assert.equal(s.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  assert.match(s.setup.systemInstruction.parts[0].text, /^1\. What do you want\?$/m);
  assert.deepEqual(s.setup.tools[0].functionDeclarations.map((f) => f.name), ['next_question', 'hang_up']);
  assert.ok(s.received.some((m) => m.realtimeInput?.audio?.mimeType === 'audio/pcm;rate=16000'), 'microphone audio forwarded');

  const charla = await srv.store.read(data.id);
  assert.deepEqual(charla.batches[0].questions.map((q) => [q.state, q.literal]), [
    ['answered', 'I want a website.'],
    ['answered', 'Next week, ideally.'],
    ['answered', 'No, that is all.'],
  ]);
  assert.equal(charla.state, 'hung_up');
  assert.equal(charla.closeReason, 'hung_up_by_gemini');
  assert.equal(charla.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(charla), /First question|Thanks, bye/, "Gemini's own words are never stored");
});

test('call refused: no API key, unknown id, foreign origin', async (t) => {
  const { base, api } = await setup(t, { env: { GEMINI_API_KEY: '', CHARLA_GEMINI_URL: 'ws://127.0.0.1:1' } });
  const { data } = await api('POST', '/api/charla', { questions: ['A?'] });
  const noKey = await fakeCall(base, data.id, []);
  assert.deepEqual(noKey.events, [{ type: 'error', code: 'no_api_key' }]);
  assert.equal(noKey.code, 4000);
  assert.equal(noKey.reason, 'no_api_key');
  const unknown = await fakeCall(base, '!!', []);
  assert.equal(unknown.reason, 'unknown_session');
  const foreign = await new Promise((resolve) => {
    import('node:http').then(({ request }) => {
      const req = request(`${base}/ws?id=${data.id}`, { headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', origin: 'https://evil.example' } });
      req.on('response', (res) => resolve(res.statusCode));
      req.on('upgrade', () => resolve(101));
      req.end();
    });
  });
  assert.equal(foreign, 403);
});

test('cli: ask, wait and more against the real server with a fake call', async (t) => {
  const { dir, base, gemini } = await setup(t);
  void gemini;
  const env = { CHARLA_URL: base, CHARLA_TOKEN: TOKEN, CHARLA_RETRY_PAUSE_MS: '0', HOME: dir };
  const qfile = join(dir, 'q.json');
  await writeFile(qfile, JSON.stringify(['Which colour?', 'How many?']));
  const asked = await run(['ask', qfile, '--no-open'], env);
  assert.equal(asked.code, 0, asked.stderr);
  const id = /id: (\S+)/.exec(asked.stdout)[1];
  assert.match(asked.stdout, new RegExp(`url: ${base}/\\?id=${id}`));

  const waiting = run(['wait', id], env);
  await sleep(100);
  // The fake page answers the first question and hangs up when the second one starts.
  const call = await fakeCall(base, id, ['Blue.']);
  assert.deepEqual(call.events.at(-1), { type: 'hungup', reason: 'hung_up_by_person' });
  const r = await waiting;
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Q1: Which colour\?\nA: Blue\.\nQ2: How many\?\nA: \(no answer\)\nPending: How many\?\n$/);

  // Written answer for the pending one, picked up by wait --written.
  const written = run(['wait', id, '--written'], env);
  await sleep(100);
  await fetch(`${base}/api/charla/${id}/written`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: 2, text: 'Three' }) });
  const w = await written;
  assert.equal(w.code, 0, w.stderr);
  assert.match(w.stdout, /Q2: How many\?\nA \(written\): Three\nPending: none\n$/);

  const q2 = join(dir, 'q2.json');
  await writeFile(q2, JSON.stringify(['And the size?']));
  const more = await run(['more', id, q2], env);
  assert.equal(more.code, 0, more.stderr);
  assert.match(more.stdout, /Batch 2 added/);
});

test('cli: exit 2 when the server is down, exit 3 without a token, exit 1 on bad input', async (t) => {
  const dir = await tmp(t);
  const qfile = join(dir, 'q.json');
  await writeFile(qfile, JSON.stringify(['A?']));
  const down = await run(['ask', qfile, '--no-open'], { CHARLA_URL: 'http://127.0.0.1:1', CHARLA_TOKEN: 'x', HOME: dir });
  assert.equal(down.code, 2);
  assert.match(down.stderr, /not reachable.*continue in text/);
  const noToken = await run(['ask', qfile, '--no-open'], { CHARLA_URL: 'http://127.0.0.1:1', HOME: dir, XDG_CONFIG_HOME: join(dir, 'cfg') });
  assert.equal(noToken.code, 3);
  assert.match(noToken.stderr, /charla serve/);
  await writeFile(qfile, '{"not":"an array"}');
  const bad = await run(['ask', qfile], { CHARLA_TOKEN: 'x', HOME: dir });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /non-empty array of strings/);
});

test('cli: serve creates a private token file, listens on 127.0.0.1 and answers /health', async (t) => {
  const dir = await tmp(t);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [CLI, 'serve'], { env: { PATH: process.env.PATH, HOME: dir, CHARLA_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGTERM'));
  let out = '';
  let errOut = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (errOut += d));
  const limit = Date.now() + 5000;
  while (!/listening on (\S+)/.test(out)) {
    if (Date.now() > limit) throw new Error(`serve did not start: ${out} ${errOut}`);
    await sleep(20);
  }
  const url = /listening on (\S+)/.exec(out)[1];
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(await (await fetch(`${url}/health`)).json(), { ok: true });
  const tokenFile = join(dir, '.config', 'charla', 'token');
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.match(errOut, /GEMINI_API_KEY is not set/);
});

test('default model: without an override the call uses exactly gemini-3.8-live', async (t) => {
  const { base, api, gemini } = await setup(t);
  assert.equal(DEFAULT_MODEL, 'gemini-3.8-live');
  const { data } = await api('POST', '/api/charla', { questions: ['What do you want?'] });
  await fakeCall(base, data.id, ['I want a website.']);
  assert.equal(gemini.sessions[0].setup.model, 'models/gemini-3.8-live');
});
