// Builds the waterfall from config/enrichment.json. Paid providers whose key is not in the
// environment are left out, so the engine runs with no keys at all.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createFileCache, createWaterfall, type Enricher } from './waterfall.ts';
import { apolloProvider } from './providers/apollo.ts';
import { pdlProvider } from './providers/pdl.ts';
import { vendorSimProvider } from './providers/vendor-sim.ts';
import { websiteProvider } from './providers/website.ts';
import type { ProfileField, Provider } from './types.ts';

export type EnrichmentConfig = {
  required_fields: ProfileField[];
  budget_ms: number;
  cache_ttl_days: { complete: number; incomplete: number };
  providers: Array<{
    name: string;
    enabled: boolean;
    env?: string;
    timeout_ms: number;
    cost_usd_per_call?: number;
    cost_usd_per_match?: number;
  }>;
};

export function buildEnricher(opts: { root: string; dataDir: string; env: NodeJS.ProcessEnv; only?: string[] }): {
  enrich: Enricher;
  active: string[];
  skipped: string[];
} {
  const config: EnrichmentConfig = JSON.parse(readFileSync(join(opts.root, 'config/enrichment.json'), 'utf8'));
  const providers: Provider[] = [];
  const skipped: string[] = [];
  for (const p of config.providers) {
    if (!p.enabled || (opts.only && !opts.only.includes(p.name))) continue;
    const key = p.env ? opts.env[p.env] : undefined;
    if (p.env && !key) {
      skipped.push(`${p.name} (no ${p.env})`);
      continue;
    }
    if (p.name === 'website') providers.push(websiteProvider(p.timeout_ms));
    else if (p.name === 'vendor-sim') providers.push(vendorSimProvider(join(opts.root, 'fixtures/vendor-sim.json'), p.timeout_ms));
    else if (p.name === 'pdl') providers.push(pdlProvider(key!, p.timeout_ms, p.cost_usd_per_match ?? 0));
    else if (p.name === 'apollo') providers.push(apolloProvider(key!, p.timeout_ms, p.cost_usd_per_call ?? 0));
    else throw new Error(`config/enrichment.json names an unknown provider "${p.name}"`);
  }
  const enrich = createWaterfall({
    providers,
    requiredFields: config.required_fields,
    budgetMs: config.budget_ms,
    cache: createFileCache(join(opts.dataDir, 'enrichment-cache.json'), config.cache_ttl_days),
  });
  return { enrich, active: providers.map((p) => p.name), skipped };
}
