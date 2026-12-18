// Free, first in the waterfall: read the company's own home page.
// It only reports what the page states outright (structured data, meta tags, script tags).
// It does not guess industry or headcount from wording: a weak guess here would stop the
// waterfall before a paid provider could give a real answer.
import { countryCode, countryFromDomain } from '../country.ts';
import { detectTech } from '../tech.ts';
import { fetchPage } from '../safe-fetch.ts';
import type { Provider, ProviderResult } from '../types.ts';

const RESERVED = /\.(example|test|invalid|localhost|local)$/;

const decode = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();

function meta(html: string, key: string): string | undefined {
  // <meta property="og:site_name" content="..."> in either attribute order.
  const k = key.replace(/[:.]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+(?:name|property)=["']${k}["'][^>]*content=["']([^"']*)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${k}["']`, 'i');
  const m = html.match(re1) ?? html.match(re2);
  return m?.[1] ? decode(m[1]) || undefined : undefined;
}

type Json = Record<string, any>;

function organizations(html: string): Json[] {
  const out: Json[] = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]);
    } catch {
      continue;
    }
    const stack: unknown[] = [data];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) stack.push(...node);
      else if (node && typeof node === 'object') {
        const n = node as Json;
        const types = ([] as string[]).concat(n['@type'] ?? []);
        if (types.some((t) => /^(Organization|Corporation|LocalBusiness)$/.test(t))) out.push(n);
        if (n['@graph']) stack.push(n['@graph']);
      }
    }
  }
  return out;
}

function employeesFrom(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  if (v && typeof v === 'object') {
    const q = v as Json;
    if (q.value !== undefined) return employeesFrom(q.value);
    const lo = Number(q.minValue);
    const hi = Number(q.maxValue);
    if (lo && hi) return Math.round((lo + hi) / 2);
    if (lo) return lo;
  }
  return undefined;
}

export function parseHomepage(html: string, domain: string): ProviderResult {
  const org = organizations(html)[0] ?? {};
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const titleName = title ? decode(title).split(/\s[|–—·-]\s/)[0] : undefined;
  const address = Array.isArray(org.address) ? org.address[0] : org.address;
  const addressCountry = typeof address?.addressCountry === 'object' ? address.addressCountry.name : address?.addressCountry;
  const founded = Number(String(org.foundingDate ?? '').slice(0, 4));

  return {
    name: (typeof org.name === 'string' && org.name.trim()) || meta(html, 'og:site_name') || titleName || undefined,
    description: meta(html, 'description') ?? meta(html, 'og:description') ?? (typeof org.description === 'string' ? org.description : undefined),
    employees: employeesFrom(org.numberOfEmployees),
    founded: founded > 1800 && founded <= new Date().getFullYear() ? founded : undefined,
    country: countryCode(addressCountry) ?? countryFromDomain(domain),
    tech: detectTech(html),
  };
}

export function websiteProvider(timeoutMs: number): Provider {
  return {
    name: 'website',
    timeoutMs,
    costPerCall: 0,
    costPerMatch: 0,
    handles: (domain) => !RESERVED.test(domain),
    async enrich(domain, signal) {
      let page;
      try {
        page = await fetchPage(`https://${domain}/`, { signal });
      } catch (err) {
        // Some company sites only answer on www.
        if ((err as NodeJS.ErrnoException).code !== 'ENOTFOUND') throw err;
        try {
          page = await fetchPage(`https://www.${domain}/`, { signal });
        } catch (err2) {
          // Neither name exists: a real answer (no website), not an outage, so it can be cached.
          if ((err2 as NodeJS.ErrnoException).code === 'ENOTFOUND') return null;
          throw err2;
        }
      }
      if (page.status >= 400 || !page.html) return null;
      const result = parseHomepage(page.html, domain);
      const found = Object.values(result).some((v) => (Array.isArray(v) ? v.length : v !== undefined));
      return found ? result : null;
    },
  };
}
