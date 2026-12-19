// Dashboard numbers, computed from what the router already writes: one event per lead
// (data/events.jsonl), the response-time assignments (data/assignments.json) and failures
// (data/dead-letter.jsonl). No personal data leaves here: company domains, tiers and reps only.
import type { Assignment } from './sla.ts';
import type { Team } from './pipeline.ts';

type LeadEvent = {
  at: string;
  submission_id: string;
  company_domain?: string | null;
  owner: string | null;
  alerted?: boolean;
  route_reason: string;
  flags: string[];
  received_to_alert_ms: number | null;
  score: { total: number; tier: string } | null;
  enrichment:
    | { cached: boolean; complete: boolean; cost_usd: number; calls: { provider: string; outcome: string; cost_usd: number }[]; profile?: { name?: string | null } }
    | { error: string }
    | null;
};

export type SlaOutcome = 'worked_first' | 'worked_after_reassign' | 'escalated' | 'open';
export const TIERS = ['A', 'B', 'C', 'Disqualified'] as const;

export type Metrics = {
  range: { days: number | null; from: string | null; to: string };
  leads: number;
  alertMs: { median: number | null; p90: number | null; alerted: number };
  enrichment: {
    attempted: number;
    complete: number;
    cached: number;
    failed: number;
    costUsd: number;
    costPerLeadUsd: number | null;
    providers: { provider: string; calls: number; hits: number; misses: number; errors: number; costUsd: number }[];
  };
  tiers: Record<string, number>;
  byDay: ({ day: string } & Record<string, number | string>)[];
  sla: {
    minutes: number;
    assigned: number;
    outcomes: Record<SlaOutcome, number>;
    /** Of the leads whose clock has run out or that were worked: share worked by the first rep. */
    workedFirstRate: number | null;
    reps: { id: string; name: string; worked: number; missed: number; open: number }[];
  };
  owners: { id: string; name: string; leads: number }[];
  notAssigned: number;
  failures: number;
  recent: {
    at: string;
    company: string | null;
    tier: string | null;
    score: number | null;
    owner: string | null;
    alertMs: number | null;
    enrichment: 'complete' | 'incomplete' | 'cached' | 'failed' | 'none';
    sla: SlaOutcome | null;
    flags: number;
  }[];
};

const DAY = 86_400_000;

function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

export function slaOutcome(a: Assignment): SlaOutcome {
  if (a.status === 'worked') return a.tried.length === 1 ? 'worked_first' : 'worked_after_reassign';
  return a.status === 'escalated' ? 'escalated' : 'open';
}

export function computeMetrics(input: {
  events: Record<string, unknown>[];
  assignments: Assignment[];
  failures: number;
  team: Team;
  slaMinutes: number;
  days: number | null;
  now?: number;
}): Metrics {
  const now = input.now ?? Date.now();
  const from = input.days ? now - input.days * DAY : null;
  // Lead events only: the response-time check logs its own events with a `type`.
  const leads = (input.events as LeadEvent[])
    .filter((e) => !(e as { type?: string }).type && e.submission_id)
    .filter((e) => from === null || Date.parse(e.at) >= from)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const ids = new Set(leads.map((e) => e.submission_id));
  const nameOf = (id: string) => input.team.reps.find((r) => r.id === id)?.name ?? id;

  // Time from form to Slack alert, for leads that alerted someone.
  const alertTimes = leads.map((e) => e.received_to_alert_ms).filter((n): n is number => typeof n === 'number').sort((a, b) => a - b);

  // Enrichment
  const providers = new Map<string, Metrics['enrichment']['providers'][number]>();
  let attempted = 0, complete = 0, cached = 0, failed = 0, costUsd = 0;
  for (const e of leads) {
    const en = e.enrichment;
    if (!en) continue;
    attempted++;
    if ('error' in en) {
      failed++;
      continue;
    }
    if (en.complete) complete++;
    if (en.cached) cached++;
    costUsd += en.cost_usd ?? 0;
    for (const c of en.calls ?? []) {
      const p = providers.get(c.provider) ?? { provider: c.provider, calls: 0, hits: 0, misses: 0, errors: 0, costUsd: 0 };
      p.calls++;
      if (c.outcome === 'hit') p.hits++;
      else if (c.outcome === 'miss') p.misses++;
      else p.errors++;
      p.costUsd += c.cost_usd ?? 0;
      providers.set(c.provider, p);
    }
  }

  // Tiers, overall and per day
  const tierOf = (e: LeadEvent) => e.score?.tier ?? 'Unscored';
  const tiers: Record<string, number> = Object.fromEntries(TIERS.map((t) => [t, 0]));
  const days = new Map<string, Record<string, number>>();
  if (from !== null) {
    // Every day of the range gets a column, so a quiet day shows as zero, not as missing.
    for (let t = from; t <= now; t += DAY) days.set(new Date(t).toISOString().slice(0, 10), {});
  }
  for (const e of leads) {
    const t = tierOf(e);
    tiers[t] = (tiers[t] ?? 0) + 1;
    const d = e.at.slice(0, 10);
    const row = days.get(d) ?? {};
    row[t] = (row[t] ?? 0) + 1;
    days.set(d, row);
  }
  const tierKeys = [...TIERS, ...(tiers.Unscored ? ['Unscored'] : [])];
  const byDay = [...days.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, row]) => ({ day, ...Object.fromEntries(tierKeys.map((t) => [t, row[t] ?? 0])) }));

  // Response time (only leads handed out by round robin carry the clock)
  const assignments = input.assignments.filter((a) => ids.has(a.submissionId));
  const outcomes: Record<SlaOutcome, number> = { worked_first: 0, worked_after_reassign: 0, escalated: 0, open: 0 };
  const reps = new Map<string, { worked: number; missed: number; open: number }>();
  const rep = (id: string) => reps.get(id) ?? (reps.set(id, { worked: 0, missed: 0, open: 0 }), reps.get(id)!);
  for (const a of assignments) {
    const o = slaOutcome(a);
    outcomes[o]++;
    // Everyone before the last holder let it go; the last holder worked it, missed it, or still has it.
    a.tried.slice(0, -1).forEach((id) => rep(id).missed++);
    const last = rep(a.tried[a.tried.length - 1]);
    if (o === 'open') last.open++;
    else if (o === 'escalated') last.missed++;
    else last.worked++;
  }
  const decided = assignments.length - outcomes.open;

  const owners = new Map<string, number>();
  for (const e of leads) if (e.owner) owners.set(e.owner, (owners.get(e.owner) ?? 0) + 1);
  const byId = new Map(input.assignments.map((a) => [a.submissionId, a]));

  return {
    range: { days: input.days, from: from === null ? leads[0]?.at ?? null : new Date(from).toISOString(), to: new Date(now).toISOString() },
    leads: leads.length,
    alertMs: { median: quantile(alertTimes, 0.5), p90: quantile(alertTimes, 0.9), alerted: alertTimes.length },
    enrichment: {
      attempted,
      complete,
      cached,
      failed,
      costUsd: round(costUsd),
      costPerLeadUsd: leads.length ? round(costUsd / leads.length) : null,
      providers: [...providers.values()].map((p) => ({ ...p, costUsd: round(p.costUsd) })),
    },
    tiers,
    byDay,
    sla: {
      minutes: input.slaMinutes,
      assigned: assignments.length,
      outcomes,
      workedFirstRate: decided ? outcomes.worked_first / decided : null,
      reps: [...reps.entries()].map(([id, r]) => ({ id, name: nameOf(id), ...r })).sort((a, b) => b.worked + b.missed + b.open - (a.worked + a.missed + a.open)),
    },
    owners: [...owners.entries()].map(([id, n]) => ({ id, name: nameOf(id), leads: n })).sort((a, b) => b.leads - a.leads),
    notAssigned: leads.filter((e) => !e.owner).length,
    failures: input.failures,
    recent: leads
      .slice(-25)
      .reverse()
      .map((e) => {
        const en = e.enrichment;
        const a = byId.get(e.submission_id);
        return {
          at: e.at,
          company: (en && !('error' in en) ? en.profile?.name : null) ?? e.company_domain ?? null,
          tier: e.score?.tier ?? null,
          score: e.score?.total ?? null,
          owner: a ? nameOf(a.repId) : e.owner ? nameOf(e.owner) : null,
          alertMs: e.received_to_alert_ms,
          enrichment: !en ? 'none' : 'error' in en ? 'failed' : en.cached ? 'cached' : en.complete ? 'complete' : 'incomplete',
          sla: a ? slaOutcome(a) : null,
          flags: e.flags?.length ?? 0,
        };
      }),
  };
}

const round = (n: number) => Math.round(n * 10000) / 10000;
