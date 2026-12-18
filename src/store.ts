// Append-only files under data/: which submissions were seen (idempotency),
// a timed event per processed lead, and a dead-letter file for failures to replay.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Store = {
  /** Records the id and returns true the first time; false for a repeat. */
  claim(submissionId: string): boolean;
  logEvent(event: Record<string, unknown>): void;
  deadLetter(entry: Record<string, unknown>): void;
  readonly dir: string;
};

function readJsonl(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function createStore(dir: string): Store {
  mkdirSync(dir, { recursive: true });
  const seenPath = join(dir, 'seen.jsonl');
  const seen = new Set(readJsonl(seenPath).map((r) => String(r.id)));
  const append = (file: string, obj: Record<string, unknown>) =>
    appendFileSync(join(dir, file), JSON.stringify(obj) + '\n');

  return {
    dir,
    claim(id) {
      if (seen.has(id)) return false;
      seen.add(id);
      append('seen.jsonl', { id, at: new Date().toISOString() });
      return true;
    },
    logEvent: (e) => append('events.jsonl', e),
    deadLetter: (e) => append('dead-letter.jsonl', e),
  };
}

export { readJsonl };
