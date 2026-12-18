// A stand-in for a paid data vendor, answering only for the fictional .example companies in
// fixtures/vendor-sim.json. It never answers for a real domain, so no invented data can end up
// on a real company's record.
import { readFileSync } from 'node:fs';
import { countryCode } from '../country.ts';
import { normalizeTech } from '../tech.ts';
import type { Provider } from '../types.ts';

export function vendorSimProvider(dataPath: string, timeoutMs: number): Provider {
  const data: Record<string, any> = JSON.parse(readFileSync(dataPath, 'utf8'));
  return {
    name: 'vendor-sim',
    timeoutMs,
    costPerCall: 0,
    costPerMatch: 0,
    handles: (domain) => domain.endsWith('.example'),
    async enrich(domain) {
      const r = data[domain];
      if (!r) return null;
      return { ...r, country: countryCode(r.country), tech: (r.tech ?? []).map(normalizeTech) };
    },
  };
}
