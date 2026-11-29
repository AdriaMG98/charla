#!/usr/bin/env node
// charla — your agent asks its questions out loud (Gemini Live) and gets your literal answers back.
// Node >= 22, no dependencies.
//
//   charla serve                                  start the local server (needs GEMINI_API_KEY for calls)
//   charla ask <questions.json|-> [--no-open]     create a charla; prints id and url and opens the browser
//   charla wait <id> [--written]                  block until you hang up; print your literal answers
//   charla more <id> <questions.json|->           add a new batch of questions to the same page
//   charla token                                  print the path of the local token file
//
// Exit codes: 0 ok · 1 usage/other error (also Node < 22) · 2 server not reachable · 3 token missing or rejected.
import './lib/node-check.mjs'; // first: on Node < 22 every command stops here with a clear message
import { readFileSync, existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const VERSION = '1.0.0';
const env = process.env;
const configHome = env.XDG_CONFIG_HOME || join(homedir(), '.config');
const dataHome = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const TOKEN_FILE = env.CHARLA_TOKEN_FILE || join(configHome, 'charla', 'token');
const DATA_DIR = env.CHARLA_DATA_DIR || join(dataHome, 'charla');
const PORT = Number(env.CHARLA_PORT || 4545);
const HOST = env.CHARLA_HOST || '127.0.0.1';
const BASE = (env.CHARLA_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const POLL_TIMEOUT_MS = 90_000; // the server answers within ~50 s
const WRITTEN_MAX_MS = Number(env.CHARLA_WRITTEN_MAX_MS) || 30 * 60_000;
const MAX_FAILURES = Number(env.CHARLA_MAX_FAILURES) || 5;
const RETRY_PAUSE_MS = env.CHARLA_RETRY_PAUSE_MS === undefined ? 2000 : Number(env.CHARLA_RETRY_PAUSE_MS);
const USAGE = 'Usage: charla serve | ask <questions.json|-> [--no-open] | wait <id> [--written] | more <id> <questions.json|-> | token | --version';

const out = (s) => process.stdout.write(s + '\n');
const err = (s) => process.stderr.write(s + '\n');
function exit(code, msg) {
  if (msg) err(msg);
  process.exit(code);
}

class NoServer extends Error {}

function readToken() {
  if (env.CHARLA_TOKEN?.trim()) return env.CHARLA_TOKEN.trim();
  if (!existsSync(TOKEN_FILE)) exit(3, `No token at ${TOKEN_FILE}. Start the server once with "charla serve": it creates it.`);
  const t = readFileSync(TOKEN_FILE, 'utf8').trim();
  if (!t) exit(3, `The token file is empty: ${TOKEN_FILE}`);
  return t;
}

function ensureToken() {
  if (env.CHARLA_TOKEN?.trim()) return env.CHARLA_TOKEN.trim();
  if (existsSync(TOKEN_FILE)) {
    const t = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  }
  mkdirSync(dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
  const t = randomBytes(32).toString('base64url');
  writeFileSync(TOKEN_FILE, t + '\n', { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  err(`Created a new token at ${TOKEN_FILE}`);
  return t;
}

async function api(token, method, path, body, timeoutMs = 20_000) {
  let r;
  try {
    r = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new NoServer(String(e?.cause?.code || e?.message || e));
  }
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (r.status === 401) exit(3, 'The server rejected the token (401). Use the same token file as the server (charla token).');
  if (r.status >= 500) throw new NoServer(`HTTP ${r.status}`);
  if (!r.ok) exit(1, `The server answered ${r.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}

function readQuestions(arg) {
  if (!arg) exit(1, 'Missing the questions JSON (a file or -).');
  let raw;
  try {
    raw = arg === '-' ? readFileSync(0, 'utf8') : readFileSync(arg, 'utf8');
  } catch {
    exit(1, `Cannot read ${arg}`);
  }
  let q;
  try {
    q = JSON.parse(raw);
  } catch {
    exit(1, 'The questions JSON is not valid.');
  }
  if (!Array.isArray(q) || !q.length || q.some((x) => typeof x !== 'string')) exit(1, 'The JSON must be a non-empty array of strings.');
  return q;
}

function openBrowser(url) {
  const isWsl = existsSync('/proc/sys/fs/binfmt_misc/WSLInterop');
  const [cmd, args] = isWsl
    ? ['cmd.exe', ['/c', 'start', '', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    p.on('error', () => err('Note: could not open the browser; open the link by hand.'));
    p.unref();
  } catch {
    err('Note: could not open the browser; open the link by hand.');
  }
}

const noServer = (why) => exit(2, `charla server not reachable at ${BASE}${why ? ` (${why})` : ''}: continue in text`);

// ---- output ----
const active = (d) => d.questions.filter((q) => q.batch === d.activeBatch);
const pendingOf = (d) => d.pending.filter((q) => q.batch === d.activeBatch).map((q) => q.text);
const isHungUp = (d) => d && d.state === 'hung_up';
const printed = new Set();

/** Prints only the person's words. Returns how many new answers were printed. */
function dump(d, { onlyNew = false } = {}) {
  let n = 0;
  for (const q of active(d)) {
    const key = `${q.batch}.${q.index}`;
    const lines = [];
    if (q.literal && !printed.has(`${key}L${q.literal}`)) {
      printed.add(`${key}L${q.literal}`);
      lines.push(`A: ${q.literal}`);
    }
    if (q.written && !printed.has(`${key}W${q.written}`)) {
      printed.add(`${key}W${q.written}`);
      lines.push(`A (written): ${q.written}`);
    }
    if (lines.length) {
      out(`Q${q.index}: ${q.text}`);
      lines.forEach(out);
      n += lines.length;
    } else if (!onlyNew && !q.literal && !q.written) {
      out(`Q${q.index}: ${q.text}`);
      out('A: (no answer)');
    }
  }
  return n;
}

async function cmdAsk(args) {
  const noOpen = args.includes('--no-open');
  const questions = readQuestions(args.find((a) => a !== '--no-open'));
  const token = readToken();
  let d;
  try {
    d = await api(token, 'POST', '/api/charla', { questions });
  } catch (e) {
    if (e instanceof NoServer) noServer(e.message);
    throw e;
  }
  if (!d?.id || !d?.url) exit(1, `Unexpected answer: ${JSON.stringify(d)}`);
  out(`id: ${d.id}`);
  out(`url: ${d.url}`);
  if (!noOpen) openBrowser(d.url);
}

async function cmdMore(args) {
  const [id, file] = args;
  if (!id) exit(1, 'Missing the charla id.');
  const questions = readQuestions(file);
  const token = readToken();
  try {
    const d = await api(token, 'POST', `/api/charla/${encodeURIComponent(id)}/batch`, { questions });
    out(`Batch ${d.activeBatch} added to ${id} (${questions.length} questions).`);
  } catch (e) {
    if (e instanceof NoServer) noServer(e.message);
    throw e;
  }
}

async function cmdWait(args) {
  const written = args.includes('--written');
  const id = args.find((a) => !a.startsWith('--'));
  if (!id) exit(1, 'Missing the charla id.');
  const token = readToken();
  const path = `/api/charla/${encodeURIComponent(id)}/wait`;
  const deadline = Date.now() + WRITTEN_MAX_MS;
  let since = 0;
  let hungUp = false;
  let last = null;
  let failures = 0;
  const finish = (d) => {
    const p = d ? pendingOf(d) : [];
    out(`Pending: ${p.length ? p.join(' | ') : 'none'}`);
    process.exit(0);
  };
  for (;;) {
    if (written && hungUp && Date.now() > deadline) {
      out('(Gave up waiting for written answers.)');
      return finish(last);
    }
    let d;
    try {
      d = await api(token, 'GET', `${path}${since ? `?since=${since}` : ''}`, null, POLL_TIMEOUT_MS);
    } catch (e) {
      if (!(e instanceof NoServer)) throw e;
      failures++;
      if (failures >= MAX_FAILURES) exit(2, `charla server not reachable (${failures} failures in a row: ${e.message}): continue in text`);
      err(`Note: transient failure (${e.message}); retry ${failures}/${MAX_FAILURES - 1}.`);
      await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
      continue;
    }
    failures = 0;
    if (!d || d.keepWaiting === true) continue;
    since = Number(d.noticeMark) || since;
    last = d;
    if (!written) {
      if (!isHungUp(d)) continue;
      dump(d);
      return finish(d);
    }
    if (!hungUp && isHungUp(d)) {
      hungUp = true;
      dump(d);
    } else dump(d, { onlyNew: true });
    if (hungUp && pendingOf(d).length === 0) return finish(d);
  }
}

async function cmdServe() {
  if (typeof globalThis.WebSocket !== 'function') exit(1, `charla needs Node 22 or later (this is ${process.version}).`);
  const { createCharlaServer, geminiKey } = await import('./lib/server.mjs');
  const token = ensureToken();
  const srv = createCharlaServer({
    dataDir: DATA_DIR,
    token,
    host: HOST,
    port: PORT,
    env,
    publicUrl: env.CHARLA_PUBLIC_URL || undefined,
    allowedHosts: (env.CHARLA_ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  });
  try {
    await srv.listen();
  } catch (e) {
    exit(1, `Cannot listen on ${HOST}:${PORT}: ${e.code || e.message}`);
  }
  out(`charla ${VERSION} listening on http://${HOST}:${srv.port}`);
  out(`data: ${DATA_DIR}`);
  if (!geminiKey(env)) err('Warning: GEMINI_API_KEY is not set. The page will load, but calls will fail with "no_api_key".');
  const stop = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'serve') await cmdServe();
  else if (cmd === 'ask') await cmdAsk(rest);
  else if (cmd === 'wait') await cmdWait(rest);
  else if (cmd === 'more') await cmdMore(rest);
  else if (cmd === 'token') out(TOKEN_FILE);
  else if (cmd === '--version' || cmd === '-v') out(VERSION);
  else exit(1, USAGE);
} catch (e) {
  if (e instanceof NoServer) noServer(e.message);
  exit(1, `Error: ${e?.message || e}`);
}
