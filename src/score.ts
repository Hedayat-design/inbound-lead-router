// Scores a lead against config/icp.json: fit (the company) + persona (the person) + intent
// (the form), then disqualifiers, then a tier. Every point comes with a reason a rep can read,
// and anything the scorer could not know is listed, so a low score from missing data can be
// told apart from a low score from a bad fit.
import type { CompanyProfile } from './enrich/types.ts';
import type { Lead } from './normalize.ts';

type Band = { min: number; max: number; points: number; reason: string };
export type IcpConfig = {
  fit: {
    max: number;
    employees: Band[];
    industries: { points: number; match: string[] };
    regions: { points: number; countries: string[] };
    tech: { points_each: number; max: number; match: string[] };
  };
  persona: { max: number; rules: Array<{ match: string[]; points: number; label: string }> };
  intent: { max: number; forms: Record<string, number> };
  disqualifiers: Array<{
    id: string;
    reason: string;
    domains?: string[];
    industries?: string[];
    employees_below?: number;
    employees_above?: number;
    titles?: string[];
    flag?: 'isDisposable' | 'isFreeEmail';
  }>;
  tiers: Array<{ tier: string; min: number }>;
};

export type Score = {
  score: number;
  tier: string;
  fit: number;
  persona: number;
  intent: number;
  /** One line per rule that added points, e.g. "+20 100-500 employees, the sweet spot". */
  reasons: string[];
  disqualified: Array<{ id: string; reason: string }>;
  /** Inputs the scorer did not have, e.g. "headcount". */
  unknown: string[];
};

export const DISQUALIFIED = 'Disqualified';

/** Whole-word, case-insensitive: "cto" matches "CTO" but not "Director". */
const hasTerm = (text: string, term: string) =>
  new RegExp(`(^|[^a-z0-9])${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(text.toLowerCase());

/** "201-500" → 350, "1000+" → 1000, "45" → 45, anything else → undefined. */
export function statedEmployees(value: string): number | undefined {
  const v = value.replace(/[,\s]/g, '');
  const range = v.match(/^(\d+)-(\d+)$/);
  if (range) return Math.round((Number(range[1]) + Number(range[2])) / 2);
  const plus = v.match(/^(\d+)\+$/);
  if (plus) return Number(plus[1]);
  return /^\d+$/.test(v) ? Number(v) : undefined;
}

export function scoreLead(lead: Lead, company: CompanyProfile | null, icp: IcpConfig): Score {
  const reasons: string[] = [];
  const unknown: string[] = [];
  const add = (points: number, reason: string) => {
    if (points) reasons.push(`+${points} ${reason}`);
    return points;
  };

  // Company data: enrichment first, then what the person typed on the form (marked as such).
  let employees = company?.employees;
  let employeesNote = '';
  if (employees === undefined) {
    employees = statedEmployees(lead.employeesStated);
    if (employees !== undefined) employeesNote = ' (as stated on the form)';
  }
  let country = company?.country;
  let countryNote = '';
  if (!country && lead.country) {
    country = lead.country.toUpperCase();
    countryNote = ' (as stated on the form)';
  }
  const industry = company?.industry?.toLowerCase();
  const tech = company?.tech ?? [];

  // ---- Fit
  let fit = 0;
  if (employees === undefined) unknown.push('headcount');
  else {
    const band = icp.fit.employees.find((b) => employees! >= b.min && employees! <= b.max);
    if (band) fit += add(band.points, `${band.reason}${employeesNote}`);
  }
  if (!industry) unknown.push('industry');
  else if (icp.fit.industries.match.some((m) => industry.includes(m))) fit += add(icp.fit.industries.points, `Industry: ${company!.industry}`);
  if (!country) unknown.push('country');
  else if (icp.fit.regions.countries.includes(country)) fit += add(icp.fit.regions.points, `Sold-into region (${country})${countryNote}`);
  const techHits = tech.filter((t) => icp.fit.tech.match.includes(t));
  if (techHits.length) fit += add(Math.min(techHits.length * icp.fit.tech.points_each, icp.fit.tech.max), `Uses ${techHits.join(', ')}`);
  fit = Math.min(fit, icp.fit.max);

  // ---- Persona: the best-matching rule, not the first.
  let persona = 0;
  if (!lead.jobTitle) unknown.push('job title');
  else {
    const best = icp.persona.rules
      .filter((r) => r.match.some((m) => hasTerm(lead.jobTitle, m)))
      .sort((a, b) => b.points - a.points)[0];
    if (best) persona = add(Math.min(best.points, icp.persona.max), `${best.label} (${lead.jobTitle})`);
  }

  // ---- Intent
  const intent = add(Math.min(icp.intent.forms[lead.form] ?? 0, icp.intent.max), `${lead.form.replace(/_/g, ' ')} form`);

  // ---- Disqualifiers: checked only on what is known; unknown headcount is not "too small".
  const disqualified: Score['disqualified'] = [];
  for (const d of icp.disqualifiers) {
    const hit =
      (d.domains && [lead.companyDomain, lead.emailDomain].some((x) => x && d.domains!.some((c) => x === c || x.endsWith(`.${c}`)))) ||
      (d.industries && industry && d.industries.some((i) => industry.includes(i))) ||
      (d.employees_below !== undefined && employees !== undefined && employees < d.employees_below) ||
      (d.employees_above !== undefined && employees !== undefined && employees > d.employees_above) ||
      (d.titles && lead.jobTitle && d.titles.some((t) => hasTerm(lead.jobTitle, t))) ||
      (d.flag && lead[d.flag]);
    if (hit) disqualified.push({ id: d.id, reason: d.reason });
  }

  const score = fit + persona + intent;
  const tier = disqualified.length ? DISQUALIFIED : (icp.tiers.find((t) => score >= t.min)?.tier ?? icp.tiers[icp.tiers.length - 1].tier);
  return { score, tier, fit, persona, intent, reasons, disqualified, unknown };
}

/** "Tier A · 85/100" or "Disqualified: Competitor domain". */
export function scoreHeadline(s: Score): string {
  if (s.tier === DISQUALIFIED) return `Disqualified: ${s.disqualified.map((d) => d.reason).join('; ')}`;
  return `Tier ${s.tier} · ${s.score}/100`;
}
