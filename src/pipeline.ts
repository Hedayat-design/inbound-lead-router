// One lead, start to finish: match it in the CRM, enrich the company, pick an owner, write it,
// score it, route it (src/route.ts), alert the owner, and start the response-time clock
// for leads handed out by round robin (src/sla.ts).
import type { Crm, CrmCompany, CrmContact } from './crm/types.ts';
import type { Enricher } from './enrich/waterfall.ts';
import type { EnrichmentResult } from './enrich/types.ts';
import { scoreHeadline, scoreLead, type IcpConfig, type Score } from './score.ts';
import { routeLead, type RoundRobin, type RoutingConfig } from './route.ts';
import type { Assignments } from './sla.ts';
import type { Lead } from './normalize.ts';
import type { Alert, Notifier } from './notify/slack.ts';
import type { Store } from './store.ts';

export type Rep = {
  id: string;
  name: string;
  role: string;
  pool: string;
  hubspot_owner_id: string | null;
  slack_user_id: string | null;
  out_of_office: boolean;
};
export type Team = { reps: Rep[]; default_owner: string };

export type PipelineDeps = {
  crm: Crm;
  notifier: Notifier;
  store: Store;
  team: Team;
  /** Which rep field holds the CRM owner id: the rep id in memory mode, the HubSpot owner id for HubSpot. */
  ownerKey: 'id' | 'hubspot_owner_id';
  /** Company enrichment waterfall. Left out, leads go through without it. */
  enrich?: Enricher;
  /** Scoring rules from config/icp.json. Left out, leads are not scored. */
  icp?: IcpConfig;
  routing: { config: RoutingConfig; rr: RoundRobin; assignments: Assignments };
};

export function flagsFor(lead: Lead, company: CrmCompany | null, contact: CrmContact | null): string[] {
  const flags: string[] = [];
  if (lead.isDisposable) flags.push('Disposable email address');
  else if (lead.isFreeEmail) flags.push(lead.companyDomain ? 'Personal email, company taken from website field' : 'Personal email and no company website');
  if (!lead.companyDomain) flags.push('No company domain, not linked to an account');
  if (company?.lifecycleStage === 'customer') flags.push('Existing customer: expansion or support, not new business');
  if (contact) flags.push('Has filled in a form before');
  return flags;
}

/** "B2B SaaS · ~310 employees · GB · founded 2017", or undefined when nothing was found. */
export function companySummary(e: EnrichmentResult | null): string | undefined {
  if (!e) return undefined;
  const p = e.profile;
  const parts = [
    p.industry,
    p.employees ? `~${p.employees.toLocaleString('en-US')} employees` : undefined,
    p.country,
    p.founded ? `founded ${p.founded}` : undefined,
    p.tech.length ? `uses ${p.tech.slice(0, 4).join(', ')}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

/** Enrichment as CRM company properties (HubSpot names; the memory CRM stores them as they are). */
export function companyProperties(e: EnrichmentResult | null): Record<string, string> {
  if (!e) return {};
  const p = e.profile;
  const out: Record<string, string> = {};
  if (p.industry) out.industry = p.industry;
  if (p.employees) out.numberofemployees = String(p.employees);
  if (p.country) out.country = p.country;
  if (p.description) out.description = p.description.slice(0, 1000);
  if (p.founded) out.founded_year = String(p.founded);
  return out;
}

export function createPipeline(deps: PipelineDeps) {
  const { crm, notifier, store, team, ownerKey } = deps;

  return async function processLead(lead: Lead, receivedAtMs: number) {
    const stages: Record<string, number> = {};
    let mark = performance.now();
    const lap = (name: string) => {
      const now = performance.now();
      stages[name] = Math.round(now - mark);
      mark = now;
    };

    // 1. Match: existing contact by email, existing account by domain.
    const useDomain = lead.companyDomain && !lead.isDisposable ? lead.companyDomain : null;
    const [contact, existingCompany] = await Promise.all([
      crm.findContactByEmail(lead.email),
      useDomain ? crm.findCompanyByDomain(useDomain) : Promise.resolve(null),
    ]);
    lap('crm_match');

    // 2. Enrich the company. Never blocks the lead: a failure here is logged and the lead goes on.
    let enrichment: EnrichmentResult | null = null;
    let enrichError: string | null = null;
    if (useDomain && deps.enrich) {
      try {
        enrichment = await deps.enrich(useDomain);
      } catch (err) {
        enrichError = (err as Error).message;
      }
      lap('enrich');
    }

    // 3. Score. Enrichment is the company's data; the form fills gaps and is marked as such.
    const score: Score | null = deps.icp ? scoreLead(lead, enrichment?.profile ?? null, deps.icp) : null;
    lap('score');

    // 4. Route.
    const route = routeLead({
      team,
      config: deps.routing.config,
      rr: deps.routing.rr,
      ownerKey,
      company: existingCompany,
      contact,
      // Unscored leads (no rules loaded) route as tier B: to the region's pool.
      tier: score?.tier ?? 'B',
      country: enrichment?.profile.country ?? (lead.country ? lead.country.toUpperCase() : undefined),
    });
    const ownerId = route.rep ? (ownerKey === 'id' ? route.rep.id : route.rep.hubspot_owner_id) : null;
    const flags = flagsFor(lead, existingCompany, contact);
    if (enrichment && !enrichment.complete) flags.push(`Enrichment incomplete, missing ${enrichment.missing.join(', ')}`);
    if (enrichError) flags.push('Enrichment failed, company not enriched');

    // 5. Write: company (if new), contact, association.
    const company =
      existingCompany ?? (useDomain ? await crm.createCompany({ name: lead.company || enrichment?.profile.name || useDomain, domain: useDomain, extra: companyProperties(enrichment) }) : null);
    const properties: Record<string, string> = {
      email: lead.email,
      firstname: lead.firstName,
      lastname: lead.lastName,
      jobtitle: lead.jobTitle,
      company: lead.company,
      country: lead.country,
    };
    if (!contact) properties.lifecyclestage = 'lead';
    // A lead handed out by round robin starts as New; the rep moving it on is what stops the clock.
    if (!contact || route.pool) properties.hs_lead_status = 'NEW';
    if (score) {
      // Custom contact properties; `npm run connect -- --seed` creates them in HubSpot.
      properties.inbound_score = String(score.score);
      properties.inbound_tier = score.tier;
      properties.inbound_score_reasons = [...score.disqualified.map((d) => `DQ ${d.reason}`), ...score.reasons].join('\n').slice(0, 1000);
    }
    // Keep an existing owner, unless the lead was handed to someone else (e.g. the owner is out).
    if (ownerId && (!contact?.ownerId || route.pool)) properties.hubspot_owner_id = ownerId;
    const saved = await crm.upsertContact({ existingId: contact?.id, properties });
    if (company) await crm.associate(saved.id, company.id);
    lap('crm_write');

    // 6. Alert the owner. Disqualified and nurture leads ping nobody; a lead that should have
    // an owner but found none goes to the channel unassigned.
    const alert: Alert = {
      lead,
      ownerName: route.rep?.name ?? 'Unassigned',
      ownerSlackId: route.rep?.slack_user_id ?? null,
      routeReason: route.reason,
      flags,
      contactUrl: crm.recordUrl('contact', saved.id),
      isNewContact: !contact,
      receivedToAlertMs: Date.now() - receivedAtMs,
      companySummary: companySummary(enrichment),
      scoreHeadline: score ? scoreHeadline(score) : undefined,
      scoreReasons: score ? [...score.reasons, ...(score.unknown.length ? [`Not known: ${score.unknown.join(', ')}`] : [])] : undefined,
      enrichmentNote: enrichment
        ? enrichment.cached
          ? 'cache'
          : [...new Set(Object.values(enrichment.profile.sources).flatMap((s) => s!.split(', ')))].join(', ') || undefined
        : undefined,
    };
    const alerted = !!route.rep || !!route.unassigned;
    if (alerted) await notifier.send(alert);

    // 7. Start the response-time clock for leads handed out by round robin.
    if (route.rep && route.pool) {
      const now = Date.now();
      deps.routing.assignments.add({
        submissionId: lead.submissionId,
        contactId: saved.id,
        repId: route.rep.id,
        pool: route.pool,
        assignedAt: now,
        deadline: now + deps.routing.config.sla.minutes * 60_000,
        tried: [route.rep.id],
        status: 'open',
        alert,
      });
    }
    lap('alert');

    const event = {
      at: new Date().toISOString(),
      submission_id: lead.submissionId,
      form: lead.form,
      email_domain: lead.emailDomain,
      company_domain: lead.companyDomain,
      contact_id: saved.id,
      company_id: company?.id ?? null,
      new_contact: !contact,
      new_company: !!company && !existingCompany,
      owner: route.rep?.id ?? null,
      route_reason: route.reason,
      alerted,
      sla_deadline: route.rep && route.pool ? new Date(Date.now() + deps.routing.config.sla.minutes * 60_000).toISOString() : null,
      flags,
      score: score
        ? { total: score.score, tier: score.tier, fit: score.fit, persona: score.persona, intent: score.intent, reasons: score.reasons, disqualified: score.disqualified, unknown: score.unknown }
        : null,
      enrichment: enrichment
        ? {
            cached: enrichment.cached,
            complete: enrichment.complete,
            missing: enrichment.missing,
            cost_usd: enrichment.costUsd,
            ms: enrichment.ms,
            calls: enrichment.calls.map((c) => ({ provider: c.provider, outcome: c.outcome, ms: c.ms, cost_usd: c.costUsd, added: c.fieldsAdded, ...(c.error ? { error: c.error } : {}) })),
            sources: enrichment.profile.sources,
            profile: { ...enrichment.profile, sources: undefined },
          }
        : enrichError
          ? { error: enrichError }
          : null,
      stages_ms: stages,
      received_to_alert_ms: alerted ? Date.now() - receivedAtMs : null,
      crm: crm.name,
      notifier: notifier.name,
    };
    store.logEvent(event);
    return event;
  };
}
