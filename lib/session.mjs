// One phone-like call: the browser's microphone <-> Gemini Live. Only the person's own words
// (Gemini's input transcription) are saved, as the answer to whichever question is active.
import { connectGemini, IN_HZ, OUT_HZ } from './gemini.mjs';

export const MS_NO_READY = 10_000;
export const MS_NO_GEMINI_AUDIO = 15_000;
export const MS_GOODBYE_GRACE = 2_000;
export const MS_GOODBYE_GRACE_MAX = 8_000;
export const MS_CALL_LIMIT = 30 * 60_000;
const START_TEXT = 'Start now: greet in one sentence and ask the first question.';

export const TOOLS = [
  {
    name: 'next_question',
    description: 'Tells the system which question you are about to ask. Call it right BEFORE asking each question, including the first one and when you go back to an earlier one.',
    parameters: { type: 'object', properties: { index: { type: 'integer', description: 'The question number as it appears in the list (starts at 1).' } }, required: ['index'] },
  },
  {
    name: 'hang_up',
    description: 'Ends the call. Use it right after saying goodbye, when the person says they are done, or when there are no questions left.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
];

export function instructions(questions, total, extra = '') {
  return [
    'You are the voice of a short call. An AI agent needs some answers from the person you are talking to, and they answer by speaking.',
    'Always speak in the same language the questions are written in. Keep a warm, direct, informal tone.',
    'You speak for the ear: short sentences, one idea each. No lists, file paths or odd acronyms.',
    `Pending questions (there are ${total} in this batch; the numbers are the batch numbers):`,
    ...questions.map((q) => `${q.index}. ${q.text}`),
    'Rules, no exceptions:',
    '1. Ask ONE question at a time, in the order of the list. Never two at once.',
    '2. BEFORE asking each question, call next_question with its number. No need to call it again when you rephrase the same question.',
    '3. If the answer is vague, short or misses the point, ask again once with other words or ask for an example. If it is still vague, move on.',
    '4. Do not summarise, interpret or repeat what the person says: just listen, acknowledge briefly ("ok", "got it") and move on.',
    '5. Start by greeting in one sentence and asking the first question.',
    '6. When the person says they are done, or the questions run out, say goodbye in ONE sentence and call hang_up.',
    'Never make up questions that are not on the list.',
    ...(extra ? [extra] : []),
  ].join('\n');
}

export class CallError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function cleanLiteral(raw) {
  return raw.replace(/\s+/g, ' ').trim();
}

export class CallSession {
  /**
   * opts: store, id, key, client {sendJson, sendAudio, close}, and optionally
   * gemini {url, model, voice, extraInstructions}, connect (adapter, for tests), times.
   */
  constructor(opts) {
    this.o = opts;
    this.t = { noReady: MS_NO_READY, noAudio: MS_NO_GEMINI_AUDIO, grace: MS_GOODBYE_GRACE, graceMax: MS_GOODBYE_GRACE_MAX, limit: MS_CALL_LIMIT, ...(opts.times || {}) };
    this.transport = null;
    this.batchIdx = 0;
    this.total = 0;
    this.callNo = 0;
    this.active = null;
    this.ready = false;
    this.closing = false;
    this.ending = false;
    this.gotGeminiAudio = false;
    this.timers = new Set();
    this.graceTimer = null;
    this.graceStart = 0;
    this.noReadyTimer = null;
    this.queue = Promise.resolve();
    this.finished = new Promise((resolve) => (this.resolveFinished = resolve));
  }

  later(ms, fn) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  /** Marks the charla in_call and connects to Gemini. Throws CallError if the call cannot start. */
  async start() {
    const { store, id, key } = this.o;
    const charla = await store.read(id);
    if (!charla) throw new CallError('unknown_session');
    this.batchIdx = charla.batches.length - 1;
    const batch = charla.batches[this.batchIdx];
    const pending = (batch?.questions ?? []).map((q, i) => ({ q, i })).filter(({ q }) => q.state === 'pending');
    if (!batch || pending.length === 0) throw new CallError('no_pending_questions');
    this.total = batch.questions.length;

    const updated = await store.mutate(id, (c) => {
      c.state = 'in_call';
      c.closeReason = null;
      c.calls.push({ n: c.calls.length + 1, start: new Date().toISOString() });
    });
    this.callNo = updated?.calls.length ?? 1;

    this.noReadyTimer = this.later(this.t.noReady, () => void this.close(`no_ready_${Math.round(this.t.noReady / 1000)}s`));
    this.later(this.t.limit, () => void this.close('time_limit'));
    const g = this.o.gemini || {};
    const connect = this.o.connect || connectGemini;
    this.transport = connect({
      key,
      ...(g.url ? { url: g.url } : {}),
      ...(g.model ? { model: g.model } : {}),
      ...(g.voice ? { voice: g.voice } : {}),
      instructions: instructions(pending.map(({ q, i }) => ({ index: i + 1, text: q.text })), this.total, g.extraInstructions),
      tools: TOOLS,
      events: {
        ready: () => this.onReady(),
        audio: (pcm) => this.onGeminiAudio(pcm),
        transcript: (role, text) => this.onTranscript(role, text),
        tool: (call) => this.onTool(call),
        interrupted: () => this.o.client.sendJson({ type: 'interrupted' }),
        closed: (reason) => void this.close(`provider_closed:${reason}`),
        error: (code) => this.onError(code),
      },
    });
  }

  /** Microphone audio (PCM16 mono at IN_HZ), forwarded to Gemini once it is ready. */
  receiveAudio(pcm) {
    if (this.closing || !this.ready) return;
    this.transport?.sendAudio(pcm);
  }

  receiveMessage(data) {
    let msg = null;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (msg && msg.type === 'hangup') void this.close('hung_up_by_person');
  }

  onReady() {
    if (this.ready || this.closing) return;
    this.ready = true;
    if (this.noReadyTimer) clearTimeout(this.noReadyTimer);
    this.o.client.sendJson({ type: 'ready', inHz: IN_HZ, outHz: OUT_HZ });
    this.later(this.t.noAudio, () => {
      if (!this.gotGeminiAudio) void this.close(`no_gemini_audio_${Math.round(this.t.noAudio / 1000)}s`);
    });
    this.transport?.sendText(START_TEXT);
  }

  onGeminiAudio(pcm) {
    if (this.closing) return;
    this.gotGeminiAudio = true;
    this.o.client.sendAudio(pcm);
    if (this.ending) this.scheduleGrace();
  }

  /** Boundary: what the person says while question i is active is the answer to i. Gemini's words are never saved. */
  onTranscript(role, text) {
    if (role !== 'user' || this.active === null || this.closing) return;
    const index = this.active;
    this.enqueue(() =>
      this.o.store.mutate(this.o.id, (c) => {
        const q = c.batches[this.batchIdx]?.questions[index];
        if (q) q.literal += text;
      }),
    );
  }

  onTool(call) {
    if (this.closing || !this.transport) return;
    if (call.name === 'next_question') {
      const index = call.args.index;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 1 || index > this.total) {
        this.transport.respondTool(call, `Invalid question number: use an integer between 1 and ${this.total}.`);
        return;
      }
      this.moveTo(index - 1);
      this.transport.respondTool(call, `Question ${index} of ${this.total} is active.`);
    } else if (call.name === 'hang_up') {
      this.transport.respondTool(call, 'Hanging up.');
      this.ending = true;
      this.scheduleGrace();
    }
  }

  moveTo(next) {
    if (this.active === next) return;
    const previous = this.active;
    this.active = next;
    if (previous !== null) this.enqueue(() => this.closeQuestion(previous));
    this.enqueue(async () => {
      const charla = await this.o.store.read(this.o.id);
      const text = charla?.batches[this.batchIdx]?.questions[next]?.text ?? '';
      this.o.client.sendJson({ type: 'question', index: next + 1, total: this.total, text });
    });
  }

  scheduleGrace() {
    const now = Date.now();
    if (this.graceTimer === null) this.graceStart = now;
    else {
      clearTimeout(this.graceTimer);
      this.timers.delete(this.graceTimer);
    }
    const leftMax = this.graceStart + this.t.graceMax - now;
    this.graceTimer = this.later(Math.max(0, Math.min(this.t.grace, leftMax)), () => void this.close('hung_up_by_gemini'));
  }

  onError(code) {
    if (this.closing) return;
    this.o.client.sendJson({ type: 'error', code });
    if (code.startsWith('provider_error') || code === 'socket_error') void this.close(`error:${code}`);
  }

  enqueue(task) {
    this.queue = this.queue.then(task).catch(() => undefined);
    return this.queue;
  }

  closeQuestion(index) {
    return this.o.store.mutate(this.o.id, (c) => {
      const q = c.batches[this.batchIdx]?.questions[index];
      if (!q) return;
      q.literal = cleanLiteral(q.literal);
      if (q.literal !== '') q.state = 'answered';
    });
  }

  /** Gives up without touching the charla (the call never started). */
  discard() {
    this.closing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    try {
      this.transport?.close();
    } catch {
      // ignore
    }
    this.resolveFinished();
  }

  /** Hangs up. Idempotent; always records the reason. */
  async close(reason) {
    if (this.closing) return;
    this.closing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    try {
      this.transport?.close();
    } catch {
      // ignore
    }
    await this.queue;
    if (this.active !== null) await this.closeQuestion(this.active).catch(() => undefined);
    await this.o.store
      .mutate(this.o.id, (c) => {
        c.state = 'hung_up';
        c.closeReason = reason;
        const call = c.calls[this.callNo - 1];
        if (call) {
          call.end = new Date().toISOString();
          call.reason = reason;
        }
        return 'notice';
      })
      .catch(() => undefined);
    this.o.client.sendJson({ type: 'hungup', reason });
    this.o.client.close();
    this.resolveFinished();
  }
}
