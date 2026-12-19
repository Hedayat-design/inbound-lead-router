// Speed-to-lead: a lead handed out by round robin has to be worked within the SLA, or it moves
// to the next rep in the same pool. "Worked" is what a rep does anyway in the CRM: lead status
// moved off New, or an activity logged. After the last reassignment it is escalated instead.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Crm } from './crm/types.ts';
import type { Alert, Notifier } from './notify/slack.ts';
import type { Rep, Team } from './pipeline.ts';
import type { RoundRobin, RoutingConfig } from './route.ts';

export type Assignment = {
  submissionId: string;
  contactId: string;
  repId: string;
  pool: string;
  assignedAt: number;
  deadline: number;
  /** Every rep this lead has been given to, in order. */
  tried: string[];
  status: 'open' | 'worked' | 'escalated';
  workedAt?: number;
  /** The alert as first sent, so a reassignment can send it again to the next rep. */
  alert: Alert;
};

export type Assignments = {
  add(a: Assignment): void;
  get(submissionId: string): Assignment | undefined;
  open(): Assignment[];
  all(): Assignment[];
  update(a: Assignment): void;
};

export function createAssignments(path: string): Assignments {
  const all: Assignment[] = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
  const save = () => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(all, null, 2));
  };
  return {
    add(a) {
      all.push(a);
      save();
    },
    get: (id) => all.find((a) => a.submissionId === id),
    open: () => all.filter((a) => a.status === 'open'),
    all: () => [...all],
    update(a) {
      const i = all.findIndex((x) => x.submissionId === a.submissionId);
      all[i] = a;
      save();
    },
  };
}

export type SweepResult = { submissionId: string; outcome: 'worked' | 'reassigned' | 'escalated'; from: string; to?: string };

export function createSlaSweeper(deps: {
  assignments: Assignments;
  crm: Crm;
  notifier: Notifier;
  team: Team;
  rr: RoundRobin;
  config: RoutingConfig;
  ownerKey: 'id' | 'hubspot_owner_id';
  log?: (event: Record<string, unknown>) => void;
}) {
  const { assignments, crm, notifier, team, rr, config, ownerKey } = deps;
  const slaMs = config.sla.minutes * 60_000;
  const repName = (id: string) => team.reps.find((r) => r.id === id)?.name ?? id;
  const ownerIdOf = (rep: Rep) => (ownerKey === 'id' ? rep.id : rep.hubspot_owner_id);
  let running = false;

  return async function sweep(now = Date.now()): Promise<SweepResult[]> {
    // One sweep at a time: a slow CRM must not let two sweeps reassign the same lead.
    if (running) return [];
    running = true;
    const results: SweepResult[] = [];
    try {
      for (const a of assignments.open().filter((x) => x.deadline <= now)) {
        const from = a.repId;
        try {
          if (await crm.wasWorked(a.contactId, a.assignedAt)) {
            assignments.update({ ...a, status: 'worked', workedAt: now });
            results.push({ submissionId: a.submissionId, outcome: 'worked', from });
            continue;
          }
          const reassignments = a.tried.length - 1;
          // Next in the same pool; if the pool is used up, the fallback pool (the SDR) before escalating.
          const next =
            reassignments < config.sla.max_reassignments
              ? (rr.next(a.pool, a.tried) ?? (a.pool !== config.fallback_pool ? rr.next(config.fallback_pool, a.tried) : null))
              : null;
          const late = `${repName(from)} didn't work it within ${config.sla.minutes} minutes`;
          if (!next) {
            assignments.update({ ...a, status: 'escalated' });
            await notifier.send({
              ...a.alert,
              notice: 'Escalated',
              // Name whoever holds it now, not who it was first sent to.
              ownerName: repName(from),
              ownerSlackId: team.reps.find((r) => r.id === from)?.slack_user_id ?? null,
              routeReason: `Escalated: ${late}, and ${a.tried.length > 1 ? `nor did ${a.tried.slice(0, -1).map(repName).join(', ')}` : 'nobody else is available'}`,
              flags: [...a.alert.flags, 'Escalated: no one has worked this lead'],
              receivedToAlertMs: now - Date.parse(a.alert.lead.submittedAt),
            });
            results.push({ submissionId: a.submissionId, outcome: 'escalated', from });
            continue;
          }
          const ownerId = ownerIdOf(next);
          if (ownerId) await crm.upsertContact({ existingId: a.contactId, properties: { hubspot_owner_id: ownerId } });
          assignments.update({ ...a, repId: next.id, assignedAt: now, deadline: now + slaMs, tried: [...a.tried, next.id] });
          await notifier.send({
            ...a.alert,
            notice: 'Reassigned',
            ownerName: next.name,
            ownerSlackId: next.slack_user_id,
            routeReason: `Reassigned: ${late}`,
            receivedToAlertMs: now - Date.parse(a.alert.lead.submittedAt),
          });
          results.push({ submissionId: a.submissionId, outcome: 'reassigned', from, to: next.id });
        } catch (err) {
          // Leave it open; the next sweep tries again.
          deps.log?.({ at: new Date(now).toISOString(), type: 'sla_error', submission_id: a.submissionId, error: (err as Error).message });
        }
      }
    } finally {
      running = false;
    }
    for (const r of results) deps.log?.({ at: new Date(now).toISOString(), type: 'sla', submission_id: r.submissionId, outcome: r.outcome, from: r.from, to: r.to ?? null });
    return results;
  };
}
