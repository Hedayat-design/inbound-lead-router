// Checks the exact requests the HubSpot adapter makes, with fetch replaced by a fake.
// This proves the request shapes match HubSpot's 2026-09 docs; only a real key proves the rest.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHubspotCrm } from '../src/crm/hubspot.ts';

type Call = { method: string; url: string; body: any; auth: string | null };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeHubspot(responses: Array<{ status: number; body?: unknown }>) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      method: init.method ?? 'GET',
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init.headers).get('authorization'),
    });
    const r = responses.shift() ?? { status: 200, body: {} };
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return calls;
}

test('contact lookup: POST search on the 2026-09 path, filtered by lowercased email, with the bearer key', async () => {
  const calls = fakeHubspot([
    { status: 200, body: { results: [{ id: '501', properties: { email: 'nina@h.example', hubspot_owner_id: '77' } }] } },
  ]);
  const contact = await createHubspotCrm('key-123').findContactByEmail('Nina@H.example');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://api.hubapi.com/crm/objects/2026-09/contacts/search');
  assert.equal(calls[0].auth, 'Bearer key-123');
  assert.deepEqual(calls[0].body.filterGroups, [{ filters: [{ propertyName: 'email', operator: 'EQ', value: 'nina@h.example' }] }]);
  assert.deepEqual(contact, { id: '501', email: 'nina@h.example', ownerId: '77', properties: { email: 'nina@h.example', hubspot_owner_id: '77' } });
});

test('no match returns null', async () => {
  fakeHubspot([{ status: 200, body: { results: [] } }]);
  assert.equal(await createHubspotCrm('k').findCompanyByDomain('none.example'), null);
});

test('new contact is created with POST and empty values left out; existing one is PATCHed by id', async () => {
  const calls = fakeHubspot([
    { status: 201, body: { id: '9', properties: { email: 'a@b.example' } } },
    { status: 200, body: { id: '9', properties: { email: 'a@b.example' } } },
  ]);
  const crm = createHubspotCrm('k');
  await crm.upsertContact({ properties: { email: 'a@b.example', jobtitle: '', company: 'B' } });
  assert.equal(calls[0].url, 'https://api.hubapi.com/crm/objects/2026-09/contacts');
  assert.deepEqual(calls[0].body, { properties: { email: 'a@b.example', company: 'B' } });
  await crm.upsertContact({ existingId: '9', properties: { firstname: 'A' } });
  assert.equal(calls[1].method, 'PATCH');
  assert.equal(calls[1].url, 'https://api.hubapi.com/crm/objects/2026-09/contacts/9');
});

test('association uses the default contact-to-company path', async () => {
  const calls = fakeHubspot([{ status: 200, body: {} }]);
  await createHubspotCrm('k').associate('9', '44');
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].url, 'https://api.hubapi.com/crm/objects/2026-09/contact/9/associations/default/company/44');
});

test('a 429 rate limit is retried; a 403 missing scope is not', async () => {
  const calls = fakeHubspot([
    { status: 429, body: { message: 'slow down' } },
    { status: 200, body: { results: [] } },
  ]);
  await createHubspotCrm('k').findContactByEmail('x@y.example');
  assert.equal(calls.length, 2);

  const calls2 = fakeHubspot([{ status: 403, body: { message: 'missing scope' } }]);
  await assert.rejects(createHubspotCrm('k').findContactByEmail('x@y.example'), /HTTP 403/);
  assert.equal(calls2.length, 1);
});

test('record links need the portal id', () => {
  assert.equal(createHubspotCrm('k').recordUrl('contact', '9'), null);
  assert.equal(createHubspotCrm('k', '123').recordUrl('contact', '9'), 'https://app.hubspot.com/contacts/123/record/0-1/9');
});
