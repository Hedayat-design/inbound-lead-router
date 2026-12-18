import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sign, verify } from '../src/signature.ts';

const secret = 's3cret';
const body = '{"a":1}';
const now = 1_800_000_000_000;
const ts = String(now / 1000);

test('accepts a correct signature', () => {
  assert.deepEqual(verify(secret, sign(secret, ts, body), ts, body, now), { ok: true });
});

test('rejects a changed body, a wrong secret and missing headers', () => {
  assert.equal(verify(secret, sign(secret, ts, body), ts, '{"a":2}', now).ok, false);
  assert.equal(verify(secret, sign('other', ts, body), ts, body, now).ok, false);
  assert.equal(verify(secret, undefined, ts, body, now).ok, false);
});

test('rejects a replay older than five minutes', () => {
  const old = String(now / 1000 - 301);
  const r = verify(secret, sign(secret, old, body), old, body, now);
  assert.deepEqual(r, { ok: false, reason: 'timestamp outside tolerance' });
});
