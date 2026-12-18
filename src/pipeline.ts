// One lead, start to finish: match it in the CRM, pick an owner, write it, alert the owner.
// Step 1 routing is deliberately simple (account owner, else the inbound queue);
// enrichment, scoring and region routing slot in between match and write in later steps.
import type { Crm, CrmCompany, CrmContact } from './crm/types.ts';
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

    // 2. Route.
    const route = chooseOwner(team, ownerKey, existingCompany, contact);
    const ownerId = ownerKey === 'id' ? route.rep.id : route.rep.hubspot_owner_id;
    const flags = flagsFor(lead, existingCompany, contact);

    // 3. Write: company (if new), contact, association.
    const company =
      existingCompany ?? (useDomain ? await crm.createCompany({ name: lead.company || useDomain, domain: useDomain }) : null);
    const properties: Record<string, string> = {
      email: lead.email,
      firstname: lead.firstName,
      lastname: lead.lastName,
      jobtitle: lead.jobTitle,
      company: lead.company,
      country: lead.country,
    };
    if (!contact) properties.lifecyclestage = 'lead';
    if (ownerId && !contact?.ownerId) properties.hubspot_owner_id = ownerId;
    const saved = await crm.upsertContact({ existingId: contact?.id, properties });
    if (company) await crm.associate(saved.id, company.id);
    lap('crm_write');

    // 4. Alert the owner.
    await notifier.send({
      lead,
      ownerName: route.rep.name,
      ownerSlackId: route.rep.slack_user_id,
      routeReason: route.reason,
      flags,
      contactUrl: crm.recordUrl('contact', saved.id),
      isNewContact: !contact,
      receivedToAlertMs: Date.now() - receivedAtMs,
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
      stages_ms: stages,
      received_to_alert_ms: Date.now() - receivedAtMs,
      crm: crm.name,
      notifier: notifier.name,
    };
    store.logEvent(event);
    return event;
  };
}
