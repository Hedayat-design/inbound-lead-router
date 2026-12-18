// The waterfall: ask providers in order, keep the first answer for each field, stop as soon as
// the required fields are filled, and cache the result by domain so the next lead from the
// same company costs nothing.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  PROFILE_FIELDS,
  type CompanyProfile,
  type EnrichmentResult,
  type ProfileField,
  type Provider,
  type ProviderCall,
  type ProviderResult,
} from './types.ts';

export type WaterfallOptions = {
  providers: Provider[];
  requiredFields: ProfileField[];
  budgetMs: number;
  cache?: EnrichmentCache;
};

const DAY = 86_400_000;

export type EnrichmentCache = {
  get(domain: string): { profile: CompanyProfile; complete: boolean } | null;
  set(domain: string, profile: CompanyProfile, complete: boolean): void;
};

export function createFileCache(path: string, ttlDays: { complete: number; incomplete: number }, now = () => Date.now()): EnrichmentCache {
  type Entry = { profile: CompanyProfile; complete: boolean; at: number };
  let data: Record<string, Entry> = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  return {
    get(domain) {
      const e = data[domain];
      if (!e) return null;
      const ttl = (e.complete ? ttlDays.complete : ttlDays.incomplete) * DAY;
      return now() - e.at < ttl ? { profile: e.profile, complete: e.complete } : null;
    },
    set(domain, profile, complete) {
      data[domain] = { profile, complete, at: now() };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(data, null, 2));
    },
  };
}

const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'number' && !Number.isFinite(v));

export function missingFields(profile: CompanyProfile, required: ProfileField[]): ProfileField[] {
  return required.filter((f) => isEmpty(profile[f]));
}

/** Adds a provider's answer to the profile without overwriting what an earlier provider found. */
export function merge(profile: CompanyProfile, result: ProviderResult, provider: string): string[] {
  const added: string[] = [];
  for (const f of PROFILE_FIELDS) {
    const v = result[f];
    if (isEmpty(profile[f]) && !isEmpty(v)) {
      (profile as Record<string, unknown>)[f] = v;
      profile.sources[f] = provider;
      added.push(f);
    }
  }
  const newTech = (result.tech ?? []).filter((t) => !profile.tech.includes(t));
  if (newTech.length) {
    profile.tech.push(...newTech);
    profile.sources.tech = profile.sources.tech ? `${profile.sources.tech}, ${provider}` : provider;
    added.push('tech');
  }
  return added;
}

function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`timed out after ${ms}ms`), { timeout: true }));
    }, ms);
  });
  return Promise.race([run(controller.signal), timeout]).finally(() => clearTimeout(timer));
}

export function createWaterfall(opts: WaterfallOptions) {
  return async function enrich(domain: string): Promise<EnrichmentResult> {
    const started = performance.now();
    const cached = opts.cache?.get(domain);
    if (cached) {
      return {
        profile: cached.profile,
        cached: true,
        complete: cached.complete,
        missing: missingFields(cached.profile, opts.requiredFields),
        calls: [],
        costUsd: 0,
        ms: Math.round(performance.now() - started),
      };
    }

    const profile: CompanyProfile = { domain, tech: [], sources: {} };
    const calls: ProviderCall[] = [];
    const deadline = Date.now() + opts.budgetMs;

    for (const p of opts.providers) {
      if (!missingFields(profile, opts.requiredFields).length) break;
      if (p.handles && !p.handles(domain)) continue;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;

      const t0 = performance.now();
      try {
        const result = await withTimeout((signal) => p.enrich(domain, signal), Math.min(p.timeoutMs, remaining));
        const ms = Math.round(performance.now() - t0);
        if (result) {
          calls.push({ provider: p.name, outcome: 'hit', ms, costUsd: p.costPerCall + p.costPerMatch, fieldsAdded: merge(profile, result, p.name) });
        } else {
          calls.push({ provider: p.name, outcome: 'miss', ms, costUsd: p.costPerCall, fieldsAdded: [] });
        }
      } catch (err) {
        const timedOut = (err as { timeout?: boolean }).timeout === true;
        calls.push({
          provider: p.name,
          outcome: timedOut ? 'timeout' : 'error',
          ms: Math.round(performance.now() - t0),
          // A timed-out or failed paid call may still have been billed; count the per-call price.
          costUsd: p.costPerCall,
          fieldsAdded: [],
          error: (err as Error).message.slice(0, 200),
        });
      }
    }

    const missing = missingFields(profile, opts.requiredFields);
    const complete = missing.length === 0;
    // Don't cache a run where every provider failed: that's an outage, not an answer.
    const anyAnswer = calls.some((c) => c.outcome === 'hit' || c.outcome === 'miss');
    if (anyAnswer) opts.cache?.set(domain, profile, complete);

    return {
      profile,
      cached: false,
      complete,
      missing,
      calls,
      costUsd: Math.round(calls.reduce((s, c) => s + c.costUsd, 0) * 1000) / 1000,
      ms: Math.round(performance.now() - started),
    };
  };
}

export type Enricher = ReturnType<typeof createWaterfall>;
