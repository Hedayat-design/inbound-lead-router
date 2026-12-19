// Routing (who gets a lead), the round robin, and the 15-minute reassignment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRoundRobin, routeLead, type RoutingConfig } from '../src/route.ts';
import { createAssignments, createSlaSweeper, type Assignment } from '../src/sla.ts';
import { createMemoryCrm } from '../src/crm/memory.ts';
import { workedFrom } from '../src/crm/hubspot.ts';
import type { Alert } from '../src/notify/slack.ts';
import type { Team } from '../src/pipeline.ts';
import type { CrmCompany } from '../src/crm/types.ts';

const root = join(import.meta.dirname, '..');
const config: RoutingConfig = JSON.parse(readFileSync(join(root, 'config/routing.json'), 'utf8'));
const baseTeam: Team = JSON.parse(readFileSync(join(root, 'config/team.json'), 'utf8'));
const teamWith = (away: string[] = []): Team => ({ ...baseTeam, reps: baseTeam.reps.map((r) => ({ ...r, out_of_office: away.includes(r.id) })) });

function route(opts: { tier?: string; country?: string; company?: CrmCompany | null; away?: string[]; contactOwner?: string }) {
  const team = teamWith(opts.away);
  return routeLead({
    team,
    config,
    rr: createRoundRobin(team),
    ownerKey: 'id',
    company: opts.company ?? null,
    contact: opts.contactOwner ? { id: 'c1', email: 'x@y.example', ownerId: opts.contactOwner, properties: {} } : null,
    tier: opts.tier ?? 'A',
    country: opts.country,
  });
}
const company = (over: Partial<CrmCompany>): CrmCompany => ({ id: 'co1', domain: 'a.example', name: 'Acme', ownerId: null, lifecycleStage: 'lead', ...over });

test('tiers A and B go to the AE pool for the country; C goes to the SDR; disqualified to nobody', () => {
  assert.equal(route({ tier: 'A', country: 'GB' }).rep?.id, 'mara');
  assert.equal(route({ tier: 'B', country: 'IN' }).rep?.id, 'aarav');
  assert.equal(route({ tier: 'A', country: 'US' }).rep?.pool, 'ae_na');
  assert.equal(route({ tier: 'C', country: 'US' }).rep?.id, 'leo');
  const dq = route({ tier: 'Disqualified', country: 'US' });
  assert.equal(dq.rep, null);
  assert.equal(dq.unassigned, undefined);
});

test('a country outside every region goes to the SDR to sort out', () => {
  const r = route({ tier: 'A', country: 'BR' });
  assert.equal(r.rep?.id, 'leo');
  assert.equal(r.pool, 'sdr');
});

test('account owners keep their accounts whatever the tier, and those leads carry no SLA', () => {
  const r = route({ tier: 'C', country: 'US', company: company({ ownerId: 'mara' }) });
  assert.equal(r.rep?.id, 'mara');
  assert.equal(r.pool, null);
  assert.equal(route({ tier: 'A', company: company({ lifecycleStage: 'customer', ownerId: 'sofia' }) }).rep?.id, 'sofia');
  assert.equal(route({ tier: 'A', country: 'GB', contactOwner: 'jonah' }).rep?.id, 'jonah');
});

test('an owner who is out of office is skipped, and the reason says so', () => {
  const r = route({ tier: 'A', country: 'GB', company: company({ ownerId: 'jonah' }), away: ['jonah'] });
  assert.equal(r.rep?.id, 'mara');
  assert.equal(r.pool, 'ae_eu');
  assert.match(r.reason, /Jonah Pierce out of office/);
});

test('when a whole pool is out the lead falls back to the SDR, and with nobody left it is flagged unassigned', () => {
  const fallback = route({ tier: 'A', country: 'GB', away: ['mara'] });
  assert.equal(fallback.rep?.id, 'leo');
  assert.match(fallback.reason, /everyone in ae_eu is out/);
  const nobody = route({ tier: 'A', country: 'GB', away: ['mara', 'leo'] });
  assert.equal(nobody.rep, null);
  assert.equal(nobody.unassigned, true);
});

test('round robin takes turns, skips reps who are out, and remembers its place across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-'));
  try {
    const path = join(dir, 'rr.json');
    const rr = createRoundRobin(baseTeam, path);
    assert.deepEqual([rr.next('ae_na')?.id, rr.next('ae_na')?.id, rr.next('ae_na')?.id], ['jonah', 'dana', 'jonah']);
    assert.equal(createRoundRobin(baseTeam, path).next('ae_na')?.id, 'dana', 'picks up where it left off');
    const away = createRoundRobin(teamWith(['jonah']));
    assert.deepEqual([away.next('ae_na')?.id, away.next('ae_na')?.id], ['dana', 'dana']);
    assert.equal(createRoundRobin(baseTeam).next('ae_na', ['jonah', 'dana']), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lead counts as worked when lead status moves off New or an activity is logged after assignment', () => {
  assert.equal(workedFrom('NEW', null, 1000), false);
  assert.equal(workedFrom('', null, 1000), false);
  assert.equal(workedFrom('ATTEMPTED_TO_CONTACT', null, 1000), true);
  assert.equal(workedFrom('NEW', new Date(500).toISOString(), 1000), false, 'activity before assignment');
  assert.equal(workedFrom('NEW', new Date(2000).toISOString(), 1000), true);
});

// ---- The sweeper, with a fake clock
function sweeperSetup(away: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'sla-'));
  const team = teamWith(away);
  const crm = createMemoryCrm(join(dir, 'crm.json'), join(root, 'fixtures/crm-seed.json'));
  const assignments = createAssignments(join(dir, 'assignments.json'));
  const sent: Alert[] = [];
  const sweep = createSlaSweeper({
    assignments,
    crm,
    notifier: { name: 'capture', send: async (a) => void sent.push(a) },
    team,
    rr: createRoundRobin(team),
    config,
    ownerKey: 'id',
  });
  return { dir, crm, assignments, sent, sweep };
}

async function assign(s: ReturnType<typeof sweeperSetup>, repId: string, pool: string, at = 0): Promise<Assignment> {
  const contact = await s.crm.upsertContact({ properties: { email: `${repId}-lead@a.example`, hs_lead_status: 'NEW', hubspot_owner_id: repId } });
  const a: Assignment = {
    submissionId: `sub-${repId}`,
    contactId: contact.id,
    repId,
    pool,
    assignedAt: at,
    deadline: at + 15 * 60_000,
    tried: [repId],
    status: 'open',
    alert: { lead: { submittedAt: new Date(at).toISOString() }, ownerName: repId, ownerSlackId: null, routeReason: 'Tier A', flags: [], contactUrl: null, isNewContact: true, receivedToAlertMs: 0 } as unknown as Alert,
  };
  s.assignments.add(a);
  return a;
}

const MIN = 60_000;

test('nothing happens before the 15 minutes are up', async () => {
  const s = sweeperSetup();
  try {
    await assign(s, 'jonah', 'ae_na');
    assert.deepEqual(await s.sweep(14 * MIN), []);
    assert.equal(s.sent.length, 0);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('an untouched lead moves to the next rep in the pool: new owner in the CRM, new alert, new clock', async () => {
  const s = sweeperSetup();
  try {
    const a = await assign(s, 'jonah', 'ae_na');
    assert.deepEqual(await s.sweep(15 * MIN), [{ submissionId: a.submissionId, outcome: 'reassigned', from: 'jonah', to: 'dana' }]);
    assert.equal(s.crm.snapshot().contacts.find((c) => c.id === a.contactId)!.ownerId, 'dana');
    assert.equal(s.sent[0].ownerName, 'Dana Okafor');
    assert.equal(s.sent[0].routeReason, "Reassigned: Jonah Pierce didn't work it within 15 minutes");
    assert.equal(s.sent[0].notice, 'Reassigned');
    assert.equal(s.assignments.get(a.submissionId)!.deadline, 30 * MIN);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a lead the rep has worked is left alone', async () => {
  const s = sweeperSetup();
  try {
    const a = await assign(s, 'jonah', 'ae_na');
    await s.crm.upsertContact({ existingId: a.contactId, properties: { hs_lead_status: 'ATTEMPTED_TO_CONTACT' } });
    assert.equal((await s.sweep(16 * MIN))[0].outcome, 'worked');
    assert.equal(s.sent.length, 0);
    assert.deepEqual(await s.sweep(60 * MIN), []);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('when the pool is used up the SDR gets it, and after the last reassignment it is escalated, not passed on forever', async () => {
  const s = sweeperSetup();
  try {
    // ae_na: jonah → dana (same pool) → leo (fallback) → escalated (two reassignments allowed).
    const b = await assign(s, 'jonah', 'ae_na');
    assert.equal((await s.sweep(15 * MIN))[0].to, 'dana');
    assert.equal((await s.sweep(30 * MIN))[0].to, 'leo');
    assert.equal((await s.sweep(45 * MIN))[0].outcome, 'escalated');
    assert.deepEqual(s.assignments.get(b.submissionId)!.tried, ['jonah', 'dana', 'leo']);
    assert.equal(s.assignments.get(b.submissionId)!.status, 'escalated');
    const last = s.sent[s.sent.length - 1];
    assert.equal(last.notice, 'Escalated');
    assert.equal(last.ownerName, 'Leo Brandt');
    assert.match(last.routeReason, /^Escalated: Leo Brandt didn't work it within 15 minutes, and nor did Jonah Pierce, Dana Okafor/);
    assert.ok(last.flags.includes('Escalated: no one has worked this lead'));
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('a rep who is out is not given the reassigned lead, and with everyone out it is escalated', async () => {
  const s = sweeperSetup(['dana']);
  try {
    await assign(s, 'jonah', 'ae_na');
    assert.equal((await s.sweep(15 * MIN))[0].to, 'leo');
    const t = sweeperSetup(['leo']);
    await assign(t, 'mara', 'ae_eu');
    assert.equal((await t.sweep(15 * MIN))[0].outcome, 'escalated');
    assert.match(t.sent[0].routeReason, /and nobody else is available$/);
    rmSync(t.dir, { recursive: true, force: true });
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
