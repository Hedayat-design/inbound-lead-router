// Dashboard numbers from the event log and the response-time assignments.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeMetrics } from '../src/metrics.ts';
import type { Assignment } from '../src/sla.ts';

const root = join(import.meta.dirname, '..');
const team = JSON.parse(readFileSync(join(root, 'config/team.json'), 'utf8'));
const NOW = Date.parse('2026-12-19T12:00:00Z');
const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();

const lead = (id: string, daysAgo: number, over: Record<string, unknown> = {}) => ({
  at: at(daysAgo),
  submission_id: id,
  company_domain: `${id}.example`,
  owner: 'mara',
  alerted: true,
  route_reason: 'Tier A',
  flags: [],
  received_to_alert_ms: 100,
  score: { total: 90, tier: 'A' },
  enrichment: { cached: false, complete: true, cost_usd: 0.1, calls: [{ provider: 'website', outcome: 'miss', cost_usd: 0 }, { provider: 'pdl', outcome: 'hit', cost_usd: 0.1 }], profile: { name: `Co ${id}` } },
  ...over,
});
const assignment = (id: string, tried: string[], status: Assignment['status']): Assignment => ({
  submissionId: id, contactId: 'c', repId: tried[tried.length - 1], pool: 'ae_na', assignedAt: 0, deadline: 0, tried, status, alert: {} as Assignment['alert'],
});

const events = [
  lead('l1', 0, { received_to_alert_ms: 50 }),
  lead('l2', 1, { received_to_alert_ms: 300, score: { total: 60, tier: 'B' } }),
  lead('l3', 1, { owner: null, alerted: false, received_to_alert_ms: null, score: { total: 0, tier: 'Disqualified' }, enrichment: null }),
  lead('l4', 2, { enrichment: { error: 'boom' }, received_to_alert_ms: 200 }),
  lead('old', 40),
  { at: at(0), type: 'sla', submission_id: 'l1', outcome: 'reassigned' },
];
const assignments = [
  assignment('l1', ['jonah'], 'worked'),
  assignment('l2', ['jonah', 'dana'], 'worked'),
  assignment('l4', ['dana', 'jonah', 'leo'], 'escalated'),
  assignment('old', ['jonah'], 'open'),
];
const m = computeMetrics({ events, assignments, failures: 2, team, slaMinutes: 15, days: 7, now: NOW });

test('only lead events inside the range count; the response-time log lines are left out', () => {
  assert.equal(m.leads, 4);
  assert.equal(m.failures, 2);
  assert.equal(m.notAssigned, 1);
  assert.equal(computeMetrics({ events, assignments, failures: 0, team, slaMinutes: 15, days: null, now: NOW }).leads, 5);
});

test('time to alert is taken over leads that alerted someone', () => {
  assert.equal(m.alertMs.alerted, 3);
  // 50, 200, 300 ms
  assert.equal(m.alertMs.median, 200);
  assert.equal(m.alertMs.p90, 300);
});

test('enrichment: complete rate, failures, cost per lead and per-provider hit rates', () => {
  assert.deepEqual({ ...m.enrichment, providers: undefined }, { attempted: 3, complete: 2, cached: 0, failed: 1, costUsd: 0.2, costPerLeadUsd: 0.05, providers: undefined });
  assert.deepEqual(m.enrichment.providers.find((p) => p.provider === 'pdl'), { provider: 'pdl', calls: 2, hits: 2, misses: 0, errors: 0, costUsd: 0.2 });
});

test('tiers per day, with empty days filled in', () => {
  assert.deepEqual(m.tiers, { A: 2, B: 1, C: 0, Disqualified: 1 });
  assert.equal(m.byDay.length, 8);
  const yesterday = m.byDay.find((d) => d.day === at(1).slice(0, 10))!;
  assert.equal(yesterday.B, 1);
  assert.equal(yesterday.Disqualified, 1);
});

test('response time: worked by the first rep, after a hand-off, escalated; each rep who let one go is counted', () => {
  assert.deepEqual(m.sla.outcomes, { worked_first: 1, worked_after_reassign: 1, escalated: 1, open: 0 });
  assert.equal(m.sla.workedFirstRate, 1 / 3);
  const rep = (id: string) => m.sla.reps.find((r) => r.id === id);
  assert.deepEqual({ ...rep('jonah') }, { id: 'jonah', name: 'Jonah Pierce', worked: 1, missed: 2, open: 0 });
  assert.deepEqual({ ...rep('leo') }, { id: 'leo', name: 'Leo Brandt', worked: 0, missed: 1, open: 0 });
});

test('recent leads carry company and routing only, newest first', () => {
  assert.equal(m.recent[0].company, 'Co l1');
  assert.equal(m.recent[0].sla, 'worked_first');
  assert.equal(m.recent.find((r) => r.tier === 'Disqualified')!.owner, null);
  assert.ok(!JSON.stringify(m).includes('@'), 'no email addresses');
});
