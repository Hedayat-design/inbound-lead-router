import { test } from 'node:test';
import assert from 'node:assert/strict';
import { domainFromWebsite, normalize, registrableDomain, validate, type RawSubmission } from '../src/normalize.ts';

const base: RawSubmission = {
  submission_id: 's1',
  submitted_at: '2026-12-19T09:00:00Z',
  form: 'demo_request',
  email: 'a@b.example',
  first_name: 'A',
  last_name: 'B',
};

test('lowercases email and fixes name casing, leaving mixed case alone', () => {
  const l = normalize({ ...base, email: '  Priya.Shah@Tessellate.EXAMPLE ', first_name: 'priya', last_name: 'SHAH' });
  assert.equal(l.email, 'priya.shah@tessellate.example');
  assert.equal(l.fullName, 'Priya Shah');
  assert.equal(normalize({ ...base, last_name: 'McDonald' }).lastName, 'McDonald');
  assert.equal(normalize({ ...base, last_name: "o'neil-smith" }).lastName, "O'Neil-Smith");
});

test('company domain comes from the work email, reduced to the registrable domain', () => {
  assert.equal(normalize({ ...base, email: 'f@eu.brightmeter.example' }).companyDomain, 'brightmeter.example');
  assert.equal(registrableDomain('finance.northgate-analytics.co.uk'), 'northgate-analytics.co.uk');
  assert.equal(registrableDomain('www.acme.com'), 'acme.com');
});

test('personal email: flagged, company domain taken from the website field or left null', () => {
  const withSite = normalize({ ...base, email: 'x@gmail.com', website: 'https://www.latticeledger.example/about' });
  assert.equal(withSite.isFreeEmail, true);
  assert.equal(withSite.companyDomain, 'latticeledger.example');
  assert.equal(normalize({ ...base, email: 'x@outlook.com' }).companyDomain, null);
});

test('disposable email is flagged', () => {
  const l = normalize({ ...base, email: 't@mailinator.com' });
  assert.equal(l.isDisposable, true);
  assert.equal(l.companyDomain, null);
});

test('website parsing copes with bare domains and junk', () => {
  assert.equal(domainFromWebsite('acme.com'), 'acme.com');
  assert.equal(domainFromWebsite('http://shop.acme.co.uk/'), 'acme.co.uk');
  assert.equal(domainFromWebsite('n/a'), null);
  assert.equal(domainFromWebsite(''), null);
});

test('validation lists every problem', () => {
  const r = validate({ submission_id: 'x', submitted_at: 'not a date', form: 'newsletter', first_name: 'A', last_name: 'B', email: 'nope' });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.ok(r.errors.includes('email is not a valid address'));
    assert.ok(r.errors.some((e) => e.startsWith('form must be one of')));
    assert.ok(r.errors.includes('submitted_at is not a date'));
  }
  assert.equal(validate(base).ok, true);
  assert.equal(validate({ ...base, company: 42 }).ok, false);
});
