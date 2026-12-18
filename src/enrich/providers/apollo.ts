// Apollo Organization Enrichment: GET /api/v1/organizations/enrich?domain=..., x-api-key header.
// Charges one credit per company looked up.
import { HttpError } from '../../retry.ts';
import { countryCode } from '../country.ts';
import { normalizeTech } from '../tech.ts';
import type { Provider, ProviderResult } from '../types.ts';

export function mapApollo(org: any): ProviderResult {
  return {
    name: org.name ?? undefined,
    industry: org.industry ?? undefined,
    employees: typeof org.estimated_num_employees === 'number' && org.estimated_num_employees > 0 ? org.estimated_num_employees : undefined,
    country: countryCode(org.country),
    description: org.short_description ?? org.seo_description ?? undefined,
    founded: typeof org.founded_year === 'number' ? org.founded_year : undefined,
    tech: Array.isArray(org.technology_names) ? org.technology_names.map((t: string) => normalizeTech(t)) : [],
  };
}

export function apolloProvider(apiKey: string, timeoutMs: number, costPerCall: number): Provider {
  return {
    name: 'apollo',
    timeoutMs,
    costPerCall,
    costPerMatch: 0,
    async enrich(domain, signal) {
      const url = `https://api.apollo.io/api/v1/organizations/enrich?domain=${encodeURIComponent(domain)}`;
      const res = await fetch(url, { headers: { 'x-api-key': apiKey, Accept: 'application/json' }, signal });
      if (res.status === 404) return null;
      if (!res.ok) throw new HttpError(res.status, await res.text(), 'Apollo organization enrich');
      const body = await res.json();
      return body?.organization && Object.keys(body.organization).length ? mapApollo(body.organization) : null;
    },
  };
}
