// Scoring against config/icp.json: every rule, the tiers, disqualifiers and unknown data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { scoreHeadline, scoreLead, statedEmployees, type IcpConfig } from '../src/score.ts';
import { normalize, validate } from '../src/normalize.ts';
import type { CompanyProfile } from '../src/enrich/types.ts';

const icp: IcpConfig = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'config/icp.json'), 'utf8'));

function lead(over: Record<string, string> = {}) {
  const v = validate({
    submission_id: 's1',
    submitted_at: '2026-12-19T10:00:00Z',
    form: 'demo_request',
    email: 'pat@acme.example',
    first_name: 'Pat',
    last_name: 'Lee',
    job_title: 'Head of Revenue Operations',
    company: 'Acme',
    ...over,
  });
  if (!v.ok) throw new Error(v.errors.join(', '));
  return normalize(v.value);
}
const company = (over: Partial<CompanyProfile> = {}): CompanyProfile => ({
  domain: 'acme.example',
  industry: 'B2B SaaS',
  employees: 250,
  country: 'GB',
  tech: ['stripe', 'segment'],
  sources: {},
  ...over,
});

test('a perfect fit scores 100, tier A, with a reason for every point', () => {
  const s = scoreLead(lead(), company(), icp);
  assert.equal(s.score, 100);
  assert.equal(s.tier, 'A');
  assert.deepEqual([s.fit, s.persona, s.intent], [50, 30, 20]);
  assert.equal(s.reasons.reduce((sum, r) => sum + Number(r.match(/^\+(\d+)/)![1]), 0), 100);
  assert.equal(scoreHeadline(s), 'Tier A · 100/100');
});

test('headcount bands: the sweet spot beats the wider band, and outside both scores nothing', () => {
  assert.equal(scoreLead(lead(), company({ employees: 300 }), icp).fit, 50);
  assert.equal(scoreLead(lead(), company({ employees: 800 }), icp).fit, 44);
  assert.equal(scoreLead(lead(), company({ employees: 30 }), icp).fit, 35);
  assert.equal(scoreLead(lead(), company({ employees: 3000 }), icp).fit, 30);
});

test('tech points are capped and only listed tools count', () => {
  assert.equal(scoreLead(lead(), company({ tech: ['stripe', 'segment', 'snowflake', 'hubspot'] }), icp).fit, 50);
  assert.equal(scoreLead(lead(), company({ tech: ['wordpress'] }), icp).fit, 40);
});

test('job titles match whole words: "Director" is not "CTO", and the best rule wins', () => {
  assert.equal(scoreLead(lead({ job_title: 'Director of Partnerships' }), company(), icp).persona, 0);
  assert.equal(scoreLead(lead({ job_title: 'CTO' }), company(), icp).persona, 12);
  // Founder (24) and CFO (30) both match; the higher one counts.
  assert.equal(scoreLead(lead({ job_title: 'Co-founder and CFO' }), company(), icp).persona, 30);
});

test('intent comes from the form', () => {
  assert.equal(scoreLead(lead({ form: 'trial_signup' }), company(), icp).intent, 12);
  assert.equal(scoreLead(lead({ form: 'content_download' }), company(), icp).intent, 4);
});

test('tiers follow the thresholds in the config', () => {
  // fit 50 + intent 4 = 54: B.  fit 20 + intent 4 = 24: C.
  assert.equal(scoreLead(lead({ form: 'content_download', job_title: 'Analyst' }), company(), icp).tier, 'B');
  assert.equal(scoreLead(lead({ form: 'content_download', job_title: 'Analyst' }), company({ industry: 'Healthcare', tech: [] }), icp).tier, 'C');
});

test('form answers fill gaps when enrichment has nothing, and say so', () => {
  const s = scoreLead(lead({ employees: '201-500', country: 'in' }), null, icp);
  assert.ok(s.reasons.includes('+20 100-500 employees, the sweet spot (as stated on the form)'));
  assert.ok(s.reasons.includes('+5 Sold-into region (IN) (as stated on the form)'));
  assert.deepEqual(s.unknown, ['industry']);
});

test('enrichment wins over the form when both have a value', () => {
  const s = scoreLead(lead({ employees: '1-10' }), company({ employees: 250 }), icp);
  assert.ok(s.reasons.includes('+20 100-500 employees, the sweet spot'));
  assert.equal(s.disqualified.length, 0);
});

test('missing data is listed, not treated as a disqualifier', () => {
  const s = scoreLead(lead({ job_title: '' }), null, icp);
  assert.deepEqual(s.unknown, ['headcount', 'industry', 'country', 'job title']);
  assert.equal(s.disqualified.length, 0);
  assert.equal(s.tier, 'C');
});

test('each disqualifier fires on its own rule', () => {
  const dq = (l: ReturnType<typeof lead>, c: CompanyProfile | null) => scoreLead(l, c, icp).disqualified.map((d) => d.id);
  assert.deepEqual(dq(lead({ email: 'sam@billing.stripe.com' }), company()), ['competitor']);
  assert.deepEqual(dq(lead(), company({ industry: 'Marketing services agency' })), ['agency']);
  assert.deepEqual(dq(lead(), company({ industry: 'E-commerce' })), ['b2c']);
  assert.deepEqual(dq(lead(), company({ employees: 8 })), ['too_small']);
  assert.deepEqual(dq(lead(), company({ employees: 12000 })), ['enterprise']);
  assert.deepEqual(dq(lead({ job_title: 'MBA Student' }), company()), ['student']);
  assert.deepEqual(dq(lead({ email: 'x@mailinator.com' }), null), ['disposable_email']);
});

test('a disqualified lead keeps its score but gets no tier, and the headline says why', () => {
  const s = scoreLead(lead({ email: 'sam@stripe.com' }), company(), icp);
  assert.equal(s.score, 100);
  assert.equal(s.tier, 'Disqualified');
  assert.equal(scoreHeadline(s), 'Disqualified: Competitor domain');
});

test('stated headcount parses ranges, open ranges and plain numbers', () => {
  assert.equal(statedEmployees('201-500'), 351);
  assert.equal(statedEmployees('1,000+'), 1000);
  assert.equal(statedEmployees('45'), 45);
  assert.equal(statedEmployees('lots'), undefined);
});
