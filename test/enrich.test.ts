// The enrichment waterfall, its providers' parsing, and the guard that stops lead-supplied
// domains from reaching internal addresses. No test here touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFileCache, createWaterfall, merge } from '../src/enrich/waterfall.ts';
import type { Provider, ProviderResult } from '../src/enrich/types.ts';
import { parseHomepage } from '../src/enrich/providers/website.ts';
import { mapPdl } from '../src/enrich/providers/pdl.ts';
import { mapApollo } from '../src/enrich/providers/apollo.ts';
import { BlockedAddressError, fetchPage, isPrivateAddress } from '../src/enrich/safe-fetch.ts';
import { countryCode, countryFromDomain } from '../src/enrich/country.ts';

function fake(name: string, result: ProviderResult | null | Error | 'hang', extra: Partial<Provider> = {}): Provider & { calls: number } {
  const p = {
    name,
    timeoutMs: 200,
    costPerCall: 0,
    costPerMatch: 0,
    calls: 0,
    async enrich(_d: string, signal: AbortSignal) {
      p.calls++;
      if (result === 'hang') return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      if (result instanceof Error) throw result;
      return result;
    },
    ...extra,
  };
  return p;
}

const required = ['industry', 'employees', 'country'] as const;

test('runs providers in order, keeps the first answer per field and records where each came from', async () => {
  const a = fake('a', { name: 'Acme', industry: 'Software', tech: ['stripe'] });
  const b = fake('b', { industry: 'Ignored', employees: 120, country: 'US', tech: ['stripe', 'segment'] });
  const r = await createWaterfall({ providers: [a, b], requiredFields: [...required], budgetMs: 1000 })('acme.example');
  assert.equal(r.profile.industry, 'Software');
  assert.equal(r.profile.employees, 120);
  assert.deepEqual(r.profile.tech, ['stripe', 'segment']);
  assert.deepEqual(r.profile.sources, { name: 'a', industry: 'a', tech: 'a, b', employees: 'b', country: 'b' });
  assert.equal(r.complete, true);
  assert.deepEqual(r.calls.map((c) => [c.provider, c.outcome]), [['a', 'hit'], ['b', 'hit']]);
});

test('stops as soon as the required fields are filled, so paid providers are not called', async () => {
  const free = fake('free', { industry: 'Software', employees: 50, country: 'GB' });
  const paid = fake('paid', { industry: 'x' }, { costPerCall: 0.05 });
  const r = await createWaterfall({ providers: [free, paid], requiredFields: [...required], budgetMs: 1000 })('a.example');
  assert.equal(paid.calls, 0);
  assert.equal(r.costUsd, 0);
});

test('a provider that errors or hangs is skipped and the next one still runs', async () => {
  const broken = fake('broken', new Error('HTTP 500'));
  const slow = fake('slow', 'hang', { timeoutMs: 30 });
  const good = fake('good', { industry: 'Fintech', employees: 300, country: 'IN' });
  const r = await createWaterfall({ providers: [broken, slow, good], requiredFields: [...required], budgetMs: 1000 })('a.example');
  assert.deepEqual(r.calls.map((c) => c.outcome), ['error', 'timeout', 'hit']);
  assert.equal(r.profile.industry, 'Fintech');
});

test('cost counts per-call prices on every call and per-match prices only on a hit', async () => {
  const miss = fake('miss', null, { costPerMatch: 0.1 });
  const perCall = fake('percall', { industry: 'Software' }, { costPerCall: 0.05 });
  const perMatch = fake('permatch', { employees: 40, country: 'US' }, { costPerMatch: 0.1 });
  const r = await createWaterfall({ providers: [miss, perCall, perMatch], requiredFields: [...required], budgetMs: 1000 })('a.example');
  assert.equal(r.costUsd, 0.15);
});

test('skips providers that do not handle the domain and reports what is still missing', async () => {
  const onlyExample = fake('sim', { industry: 'x' }, { handles: (d) => d.endsWith('.example') });
  const r = await createWaterfall({ providers: [onlyExample], requiredFields: [...required], budgetMs: 1000 })('real.com');
  assert.equal(onlyExample.calls, 0);
  assert.equal(r.complete, false);
  assert.deepEqual(r.missing, ['industry', 'employees', 'country']);
});

test('the cache answers the second lead from the same company for free, but an outage is not cached', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'enrich-'));
  try {
    let now = 0;
    const cache = createFileCache(join(dir, 'cache.json'), { complete: 30, incomplete: 3 }, () => now);
    const p = fake('p', { industry: 'Software', employees: 10, country: 'US' });
    const enrich = createWaterfall({ providers: [p], requiredFields: [...required], budgetMs: 1000, cache });
    await enrich('a.example');
    const second = await enrich('a.example');
    assert.equal(p.calls, 1);
    assert.equal(second.cached, true);
    now = 31 * 86_400_000;
    await enrich('a.example');
    assert.equal(p.calls, 2, 'expired after 30 days');

    const down = fake('down', new Error('HTTP 503'));
    const enrichDown = createWaterfall({ providers: [down], requiredFields: [...required], budgetMs: 1000, cache });
    await enrichDown('b.example');
    await enrichDown('b.example');
    assert.equal(down.calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('merge never overwrites and ignores empty values', () => {
  const profile = { domain: 'a', tech: [], sources: {} } as any;
  merge(profile, { industry: '', employees: NaN, country: 'US' }, 'x');
  merge(profile, { country: 'GB' }, 'y');
  assert.deepEqual(profile.sources, { country: 'x' });
  assert.equal(profile.industry, undefined);
});

test('home page: reads structured data, meta tags and script tags, and does not guess industry', () => {
  const html = `<html><head><title>Acme Billing | Usage-based billing</title>
    <meta content="Meter usage &amp; invoice it." name="description">
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebSite"},
      {"@type":"Organization","name":"Acme Inc","foundingDate":"2016-03-01",
       "numberOfEmployees":{"@type":"QuantitativeValue","minValue":51,"maxValue":200},
       "address":{"@type":"PostalAddress","addressCountry":"United Kingdom"}}]}</script>
    <script src="https://js.stripe.com/v3"></script><script src="https://js.hs-scripts.com/1.js"></script>
    </head></html>`;
  const r = parseHomepage(html, 'acme.io');
  assert.equal(r.name, 'Acme Inc');
  assert.equal(r.description, 'Meter usage & invoice it.');
  assert.equal(r.employees, 126);
  assert.equal(r.founded, 2016);
  assert.equal(r.country, 'GB');
  assert.deepEqual(r.tech, ['stripe', 'hubspot']);
  assert.equal(r.industry, undefined);
});

test('home page with no structured data: name from the title, country from a country-code domain only', () => {
  const html = '<title>Northgate — Analytics for finance</title><meta property="og:description" content="x">';
  assert.equal(parseHomepage(html, 'northgate.co.uk').name, 'Northgate');
  assert.equal(parseHomepage(html, 'northgate.co.uk').country, 'GB');
  assert.equal(parseHomepage(html, 'northgate.io').country, undefined);
});

test('PDL and Apollo responses map to the same profile shape', () => {
  const pdl = mapPdl({ display_name: 'Acme', industry: 'computer software', employee_count: 0, size: '51-200', location: { country: 'united states' }, summary: 's', founded: 2015 });
  assert.deepEqual({ ...pdl, tech: undefined }, { name: 'Acme', industry: 'computer software', employees: 126, country: 'US', description: 's', founded: 2015, tech: undefined });
  const apollo = mapApollo({ name: 'Acme', industry: 'information technology & services', estimated_num_employees: 1600, country: 'United States', short_description: 'd', founded_year: 2015, technology_names: ['Stripe', 'Google BigQuery'] });
  assert.equal(apollo.employees, 1600);
  assert.equal(apollo.country, 'US');
  assert.deepEqual(apollo.tech, ['stripe', 'bigquery']);
});

test('country names and domain endings become ISO codes', () => {
  assert.equal(countryCode('United Kingdom'), 'GB');
  assert.equal(countryCode('uk'), 'GB');
  assert.equal(countryCode('de'), 'DE');
  assert.equal(countryCode('Atlantis'), undefined);
  assert.equal(countryFromDomain('acme.in'), 'IN');
  assert.equal(countryFromDomain('acme.ai'), undefined);
});

test('internal addresses are recognised, including IPv6 and IPv4-mapped forms', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('a lead cannot point the fetcher at this machine, cloud metadata, odd ports or other schemes', async () => {
  for (const url of ['http://localhost/', 'http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'https://example.com:8080/', 'file:///etc/passwd']) {
    await assert.rejects(fetchPage(url), BlockedAddressError, url);
  }
});
