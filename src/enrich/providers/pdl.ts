// People Data Labs Company Enrichment: GET /v5/company/enrich?website=..., X-Api-Key header.
// A 404 means no match, which PDL does not charge for.
import { HttpError } from '../../retry.ts';
import { countryCode } from '../country.ts';
import { normalizeTech } from '../tech.ts';
import type { Provider, ProviderResult } from '../types.ts';

// PDL's canonical size bands, e.g. "51-200", "10001+".
function sizeMidpoint(size: unknown): number | undefined {
  const m = String(size ?? '').match(/^(\d+)-(\d+)$/);
  if (m) return Math.round((Number(m[1]) + Number(m[2])) / 2);
  const plus = String(size ?? '').match(/^(\d+)\+$/);
  return plus ? Number(plus[1]) : undefined;
}

export function mapPdl(r: any): ProviderResult {
  return {
    name: r.display_name ?? r.name ?? undefined,
    industry: r.industry ?? undefined,
    // employee_count counts linked profiles and can run low for small companies; the
    // self-reported size band is the fallback.
    employees: typeof r.employee_count === 'number' && r.employee_count > 0 ? r.employee_count : sizeMidpoint(r.size),
    country: countryCode(r.location?.country),
    description: r.summary ?? r.headline ?? undefined,
    founded: typeof r.founded === 'number' ? r.founded : undefined,
    tech: Array.isArray(r.technologies_used) ? r.technologies_used.map((t: any) => normalizeTech(String(t.name ?? t))) : [],
  };
}

export function pdlProvider(apiKey: string, timeoutMs: number, costPerMatch: number): Provider {
  return {
    name: 'pdl',
    timeoutMs,
    costPerCall: 0,
    costPerMatch,
    async enrich(domain, signal) {
      const url = `https://api.peopledatalabs.com/v5/company/enrich?website=${encodeURIComponent(domain)}`;
      const res = await fetch(url, { headers: { 'X-Api-Key': apiKey, Accept: 'application/json' }, signal });
      if (res.status === 404) return null;
      if (!res.ok) throw new HttpError(res.status, await res.text(), 'PDL company enrich');
      return mapPdl(await res.json());
    },
  };
}
