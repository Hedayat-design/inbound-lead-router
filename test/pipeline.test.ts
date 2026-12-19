// End to end over real HTTP: signed webhook in, memory CRM and a captured alert out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createMemoryCrm } from '../src/crm/memory.ts';
import { buildSlackMessage, type Alert, type Notifier } from '../src/notify/slack.ts';
import { createStore } from '../src/store.ts';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, sign } from '../src/signature.ts';
import type { Team } from '../src/pipeline.ts';
import { buildEnricher } from '../src/enrich/index.ts';

const root = join(import.meta.dirname, '..');
const secret = 'test-secret';
const team: Team = JSON.parse(readFileSync(join(root, 'config/team.json'), 'utf8'));
const fixtures: Record<string, string>[] = JSON.parse(readFileSync(join(root, 'fixtures/leads.json'), 'utf8'));
const fixture = (id: string) => {
  const { _case, ...lead } = fixtures.find((f) => f.submission_id === id)!;
  return lead;
};

let dir: string;
let base: string;
let app: ReturnType<typeof createApp>;
let crm: ReturnType<typeof createMemoryCrm>;
const alerts: Alert[] = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'inbound-router-'));
  crm = createMemoryCrm(join(dir, 'crm.json'), join(root, 'fixtures/crm-seed.json'));
  const notifier: Notifier = { name: 'capture', send: async (a) => void alerts.push(a) };
  // Only the simulated vendor: these tests must not reach the internet.
  const { enrich } = buildEnricher({ root, dataDir: dir, env: {}, only: ['vendor-sim'] });
  const icp = JSON.parse(readFileSync(join(root, 'config/icp.json'), 'utf8'));
  app = createApp({ enrich, icp, crm, notifier, store: createStore(dir), team, ownerKey: 'id', webhookSecret: secret, publicDir: join(root, 'public'), quiet: true });
  await new Promise<void>((r) => app.server.listen(0, r));
  base = `http://localhost:${(app.server.address() as AddressInfo).port}`;
});

after(() => {
  app.server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function send(lead: Record<string, string>, opts: { secret?: string } = {}) {
  const body = JSON.stringify(lead);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${base}/webhook/inbound`, {
    method: 'POST',
    headers: { [SIGNATURE_HEADER]: sign(opts.secret ?? secret, ts, body), [TIMESTAMP_HEADER]: ts },
    body,
  });
  const json = await res.json();
  await app.drain();
  return { status: res.status, json };
}

const lastAlert = () => alerts[alerts.length - 1];

test('new strong-fit lead: accepted, company and contact created, alert sent to the inbound queue', async () => {
  const r = await send(fixture('fx-001'));
  assert.equal(r.status, 202);
  const db = crm.snapshot();
  const contact = db.contacts.find((c) => c.email === 'priya.shah@tessellate.example');
  assert.ok(contact, 'contact created with lowercased email');
  assert.equal(contact.properties.lifecyclestage, 'lead');
  const company = db.companies.find((c) => c.domain === 'tessellate.example');
  assert.ok(company, 'company created from the email domain');
  assert.ok(db.associations.some((a) => a.contactId === contact.id && a.companyId === company.id));
  assert.equal(lastAlert().ownerName, 'Leo Brandt');
  assert.equal(lastAlert().isNewContact, true);
});

test('the same submission twice creates one contact and one alert', async () => {
  const before = alerts.length;
  const r = await send(fixture('fx-001'));
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 'duplicate');
  assert.equal(alerts.length, before);
  assert.equal(crm.snapshot().contacts.filter((c) => c.email === 'priya.shah@tessellate.example').length, 1);
});

test('existing customer goes to their CSM and is flagged', async () => {
  await send(fixture('fx-002'));
  assert.equal(lastAlert().ownerName, 'Sofia Ruiz');
  assert.match(lastAlert().routeReason, /Existing customer/);
  assert.ok(lastAlert().flags.some((f) => f.startsWith('Existing customer')));
});

test('a subdomain email matches the account owned by an AE', async () => {
  await send(fixture('fx-003'));
  assert.equal(lastAlert().ownerName, 'Mara Lindqvist');
  assert.equal(crm.snapshot().companies.filter((c) => c.domain === 'brightmeter.example').length, 1, 'no duplicate company');
});

test('a returning contact with different email casing is updated, not duplicated, and keeps its owner', async () => {
  await send(fixture('fx-004'));
  const matches = crm.snapshot().contacts.filter((c) => c.email === 'nina.howell@harbourline.example');
  assert.equal(matches.length, 1);
  assert.equal(matches[0].ownerId, 'jonah');
  assert.equal(lastAlert().ownerName, 'Jonah Pierce');
  assert.equal(lastAlert().isNewContact, false);
});

test('personal email with no website: contact saved without a company, flagged', async () => {
  const companiesBefore = crm.snapshot().companies.length;
  await send(fixture('fx-006'));
  assert.equal(crm.snapshot().companies.length, companiesBefore);
  assert.ok(lastAlert().flags.includes('No company domain, not linked to an account'));
});

test('unsigned or wrongly signed requests are refused and nothing is written', async () => {
  const contactsBefore = crm.snapshot().contacts.length;
  const r = await send({ ...fixture('fx-008'), submission_id: 'forged' }, { secret: 'wrong' });
  assert.equal(r.status, 401);
  const unsigned = await fetch(`${base}/webhook/inbound`, { method: 'POST', body: JSON.stringify(fixture('fx-008')) });
  assert.equal(unsigned.status, 401);
  assert.equal(crm.snapshot().contacts.length, contactsBefore);
});

test('an invalid submission gets 422 with every reason', async () => {
  const r = await send(fixture('fx-009'));
  assert.equal(r.status, 422);
  assert.ok(r.json.details.includes('email is required'));
});

test('the site form route stamps, signs and routes a browser submission', async () => {
  const res = await fetch(`${base}/site/demo-request`, {
    method: 'POST',
    body: JSON.stringify({ form: 'demo_request', email: 'hannah.price@finance.northgate-analytics.co.uk', first_name: 'Hannah', last_name: 'Price' }),
  });
  assert.equal(res.status, 202);
  await app.drain();
  assert.ok(crm.snapshot().companies.some((c) => c.domain === 'northgate-analytics.co.uk'));
});

test('every processed lead is logged with stage timings', () => {
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.length >= 6);
  for (const e of events) {
    assert.equal(typeof e.received_to_alert_ms, 'number');
    assert.ok('crm_match' in e.stages_ms && 'crm_write' in e.stages_ms && 'alert' in e.stages_ms);
  }
});

test('the Slack message has the owner, reasons and flags, and no CRM button in memory mode', () => {
  const msg = buildSlackMessage(alerts.find((a) => a.ownerName === 'Sofia Ruiz')!);
  const s = JSON.stringify(msg.blocks);
  assert.match(msg.text, /Omar Diallo, Quillstack → Sofia Ruiz/);
  assert.match(s, /Existing customer/);
  assert.doesNotMatch(s, /Open in CRM/);
});

test('a new company is enriched before it is written, and the alert and log say so', async () => {
  const r = await send({ ...fixture('fx-001'), submission_id: 'enrich-001' });
  assert.equal(r.status, 202);
  const company = crm.snapshot().companies.find((c) => c.domain === 'tessellate.example')!;
  assert.deepEqual(company.extra, {
    industry: 'B2B SaaS',
    numberofemployees: '310',
    country: 'GB',
    description: 'Workflow analytics for product-led SaaS teams.',
    founded_year: '2017',
  });
  assert.match(lastAlert().companySummary!, /^B2B SaaS · ~310 employees · GB · founded 2017 · uses stripe, segment, hubspot$/);
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const e = events.find((x) => x.submission_id === 'enrich-001');
  assert.equal(e.enrichment.complete, true);
  assert.equal(e.enrichment.sources.industry, 'vendor-sim');
  assert.equal(typeof e.stages_ms.enrich, 'number');
});

test('a company no provider knows still goes through, flagged as incomplete', async () => {
  await send({ ...fixture('fx-005'), submission_id: 'enrich-005' });
  assert.ok(lastAlert().flags.includes('Enrichment incomplete, missing industry, employees, country'));
  assert.equal(lastAlert().companySummary, undefined);
});

test('every lead is scored: tier on the contact, in the alert and in the log', async () => {
  await send({ ...fixture('fx-001'), submission_id: 'score-001' });
  const contact = crm.snapshot().contacts.find((c) => c.email === 'priya.shah@tessellate.example')!;
  assert.equal(contact.properties.inbound_tier, 'A');
  assert.equal(contact.properties.inbound_score, '100');
  assert.equal(lastAlert().scoreHeadline, 'Tier A · 100/100');
  assert.match(buildSlackMessage(lastAlert()).text, /^\[Tier A · 100\/100\] Demo request/);

  await send({ ...fixture('fx-006'), submission_id: 'score-006' });
  assert.equal(lastAlert().scoreHeadline, 'Disqualified: Student or job seeker');
  const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const e = events.find((x) => x.submission_id === 'score-006');
  assert.deepEqual(e.score.disqualified, [{ id: 'student', reason: 'Student or job seeker' }]);
});
