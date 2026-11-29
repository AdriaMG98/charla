// One JSON file per charla: <dataDir>/<id>.json. Writes are atomic and serialized per charla.
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const VALID_ID = /^[A-Za-z0-9_-]{6,64}$/;

export function validId(id) {
  return typeof id === 'string' && VALID_ID.test(id);
}

export function newQuestions(texts) {
  return texts.map((text) => ({ text, state: 'pending', literal: '' }));
}

export class Store {
  constructor(dir, { now = Date.now, newId = () => randomBytes(12).toString('base64url') } = {}) {
    this.dir = dir;
    this.now = now;
    this.newId = newId;
    this.changes = new EventEmitter();
    this.changes.setMaxListeners(0);
    this.queues = new Map();
  }

  path(id) {
    if (!validId(id)) throw new Error('invalid_id');
    return join(this.dir, `${id}.json`);
  }

  async create(questions) {
    const id = this.newId();
    const at = new Date(this.now()).toISOString();
    const charla = {
      id,
      state: 'waiting', // waiting | in_call | hung_up
      closeReason: null,
      created: at,
      updated: at,
      mark: 1, // goes up with every saved change
      noticeMark: 0, // mark of the last change that wakes up `wait`: hang-up or written answer
      batches: [{ created: at, questions: newQuestions(questions) }],
      calls: [],
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.write(charla);
    return charla;
  }

  async read(id) {
    if (!validId(id)) return null;
    try {
      return JSON.parse(await readFile(this.path(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  /** Reads, applies `change`, bumps the mark and writes atomically. `change` returning 'notice' wakes up waiters. */
  mutate(id, change) {
    const previous = this.queues.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const charla = await this.read(id);
        if (!charla) return null;
        const effect = change(charla);
        charla.mark += 1;
        if (effect === 'notice') charla.noticeMark = charla.mark;
        charla.updated = new Date(this.now()).toISOString();
        await this.write(charla);
        this.changes.emit(id, charla);
        return charla;
      });
    this.queues.set(id, next);
    next
      .finally(() => {
        if (this.queues.get(id) === next) this.queues.delete(id);
      })
      .catch(() => undefined);
    return next;
  }

  async write(charla) {
    const target = this.path(charla.id);
    const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(charla, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, target);
  }
}

/** What the API returns: questions flattened with their batch and 1-based index inside the batch. */
export function view(charla) {
  const questions = charla.batches.flatMap((batch, b) =>
    batch.questions.map((q, i) => ({
      batch: b + 1,
      index: i + 1,
      text: q.text,
      state: q.state,
      literal: q.literal,
      ...(q.written !== undefined ? { written: q.written } : {}),
    })),
  );
  return {
    id: charla.id,
    state: charla.state,
    closeReason: charla.closeReason,
    mark: charla.mark,
    noticeMark: charla.noticeMark,
    activeBatch: charla.batches.length,
    questions,
    pending: questions.filter((q) => q.state === 'pending'),
    calls: charla.calls,
    created: charla.created,
    updated: charla.updated,
  };
}
