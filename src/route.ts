// Who gets a lead. In order:
//   1. Disqualified → nobody (written to the CRM, no rep is pinged)
//   2. Existing customer → their CSM
//   3. Account owner, then contact owner, unless they're out of office
//   4. Tier → pool (config/routing.json); "region" picks the AE pool for the country
//   5. Round robin within the pool, skipping anyone out of office
// Only step 5 hands a lead to someone who didn't already own it, so only those leads
// carry a response-time SLA and can be reassigned.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CrmCompany, CrmContact } from './crm/types.ts';
import type { Rep, Team } from './pipeline.ts';

export type RoutingConfig = {
  tiers: Record<string, string>;
  regions: Record<string, string[]>;
  unknown_region_pool: string;
  fallback_pool: string;
  sla: { minutes: number; max_reassignments: number; check_every_seconds: number };
};

export type Route = {
  rep: Rep | null;
  reason: string;
  /** Set when the rep came from a round robin: the pool, so a reassignment stays in it. */
  pool: string | null;
  /** No rep could be found for a lead that should have one: alert the channel unassigned. */
  unassigned?: true;
};

export type RoundRobin = {
  /** Next available rep in the pool after the last one used, skipping `exclude` and anyone out. */
  next(pool: string, exclude?: string[]): Rep | null;
};

export function createRoundRobin(team: Team, statePath?: string): RoundRobin {
  let last: Record<string, string> = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
  return {
    next(pool, exclude = []) {
      const members = team.reps.filter((r) => r.pool === pool);
      if (!members.length) return null;
      const start = members.findIndex((r) => r.id === last[pool]) + 1;
      for (let i = 0; i < members.length; i++) {
        const rep = members[(start + i) % members.length];
        if (rep.out_of_office || exclude.includes(rep.id)) continue;
        last = { ...last, [pool]: rep.id };
        if (statePath) {
          mkdirSync(dirname(statePath), { recursive: true });
          writeFileSync(statePath, JSON.stringify(last, null, 2));
        }
        return rep;
      }
      return null;
    },
  };
}

export function poolFor(tier: string, country: string | undefined, config: RoutingConfig): string | null {
  const target = config.tiers[tier] ?? config.fallback_pool;
  if (target === 'none') return null;
  if (target !== 'region') return target;
  const pool = Object.entries(config.regions).find(([, countries]) => country && countries.includes(country))?.[0];
  return pool ?? config.unknown_region_pool;
}

export function routeLead(input: {
  team: Team;
  config: RoutingConfig;
  rr: RoundRobin;
  ownerKey: 'id' | 'hubspot_owner_id';
  company: CrmCompany | null;
  contact: CrmContact | null;
  tier: string;
  country: string | undefined;
}): Route {
  const { team, config, rr, ownerKey, company, contact, tier, country } = input;
  const byOwnerId = (id: string | null) => (id ? team.reps.find((r) => (ownerKey === 'id' ? r.id : r.hubspot_owner_id) === id) : undefined);
  const away: string[] = [];
  const available = (rep: Rep | undefined) => {
    if (rep?.out_of_office) away.push(rep.name);
    return rep && !rep.out_of_office ? rep : undefined;
  };

  if (tier === 'Disqualified') return { rep: null, reason: 'Disqualified, no rep assigned', pool: null };

  if (company?.lifecycleStage === 'customer') {
    const csm = available(byOwnerId(company.ownerId)) ?? rr.next('cs');
    if (csm) return { rep: csm, reason: `Existing customer (${company.name})`, pool: null };
  }
  const accountOwner = available(byOwnerId(company?.ownerId ?? null));
  if (accountOwner) return { rep: accountOwner, reason: `Owns the ${company!.name} account`, pool: null };
  const contactOwner = available(byOwnerId(contact?.ownerId ?? null));
  if (contactOwner) return { rep: contactOwner, reason: 'Already owns this contact', pool: null };

  const note = away.length ? ` (${away.join(', ')} out of office)` : '';
  const pool = poolFor(tier, country, config);
  if (!pool) return { rep: null, reason: `Tier ${tier}: nurture, no rep assigned${note}`, pool: null };
  const rep = rr.next(pool);
  if (rep) return { rep, reason: `Tier ${tier}, ${pool} round robin${note}`, pool };
  const fallback = pool !== config.fallback_pool ? rr.next(config.fallback_pool) : null;
  if (fallback) return { rep: fallback, reason: `Tier ${tier}: everyone in ${pool} is out, sent to ${config.fallback_pool}${note}`, pool: config.fallback_pool };
  return { rep: null, reason: `Tier ${tier}: nobody in ${pool} is available${note}`, pool: null, unassigned: true };
}
