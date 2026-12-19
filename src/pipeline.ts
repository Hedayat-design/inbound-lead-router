// One lead, start to finish: match it in the CRM, enrich the company, pick an owner, write it,
// score it, alert the owner. Routing is still simple (account owner, else the inbound queue);
// region and tier routing come in step 4.
import type { Crm, CrmCompany, CrmContact } from './crm/types.ts';
import type { Enricher } from './enrich/waterfall.ts';
import type { EnrichmentResult } from './enrich/types.ts';
import { scoreHeadline, scoreLead, type IcpConfig, type Score } from './score.ts';
import type { Lead } from './normalize.ts';
import type { Notifier } from './notify/slack.ts';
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
};

export type Route = { rep: Rep; reason: string };

export function chooseOwner(
  team: Team,
  ownerKey: PipelineDeps['ownerKey'],
  company: CrmCompany | null,
  contact: CrmContact | null,
): Route {
  const byOwnerId = (ownerId: string | null) =>
    ownerId ? team.reps.find((r) => (ownerKey === 'id' ? r.id : r.hubspot_owner_id) === ownerId) : undefined;
  const fallback = team.reps.find((r) => r.id === team.default_owner);
  if (!fallback) throw new Error(`default_owner "${team.default_owner}" is not in team.json`);

  if (company?.lifecycleStage === 'customer') {
    const owner = byOwnerId(company.ownerId) ?? team.reps.find((r) => r.pool === 'cs');
    if (owner) return { rep: owner, reason: `Existing customer (${company.name})` };
  }
  const accountOwner = byOwnerId(company?.ownerId ?? null);
  if (accountOwner) return { rep: accountOwner, reason: `Owns the ${company!.name} account` };
  const contactOwner = byOwnerId(contact?.ownerId ?? null);
  if (contactOwner) return { rep: contactOwner, reason: 'Already owns this contact' };
  return { rep: fallback, reason: 'Inbound queue, no account owner yet' };
}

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
    const route = chooseOwner(team, ownerKey, existingCompany, contact);
    const ownerId = ownerKey === 'id' ? route.rep.id : route.rep.hubspot_owner_id;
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
    if (score) {
      // Custom contact properties; `npm run connect -- --seed` creates them in HubSpot.
      properties.inbound_score = String(score.score);
      properties.inbound_tier = score.tier;
      properties.inbound_score_reasons = [...score.disqualified.map((d) => `DQ ${d.reason}`), ...score.reasons].join('\n').slice(0, 1000);
    }
    if (ownerId && !contact?.ownerId) properties.hubspot_owner_id = ownerId;
    const saved = await crm.upsertContact({ existingId: contact?.id, properties });
    if (company) await crm.associate(saved.id, company.id);
    lap('crm_write');

    // 6. Alert the owner.
    await notifier.send({
      lead,
      ownerName: route.rep.name,
      ownerSlackId: route.rep.slack_user_id,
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
    });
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
      owner: route.rep.id,
      route_reason: route.reason,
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
      received_to_alert_ms: Date.now() - receivedAtMs,
      crm: crm.name,
      notifier: notifier.name,
    };
    store.logEvent(event);
    return event;
  };
}
