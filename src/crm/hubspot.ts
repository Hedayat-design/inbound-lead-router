// HubSpot CRM adapter on the date-versioned API (2026-09): contacts, companies, associations.
// Authenticates with a service key (Development > Keys > Service keys), sent as a Bearer token.
// Scopes: crm.objects.contacts.read/write, crm.objects.companies.read/write, crm.objects.owners.read.
import { fetchJson, withRetry } from '../retry.ts';
import type { Crm, CrmCompany, CrmContact } from './types.ts';

export const HUBSPOT_API = 'https://api.hubapi.com';
export const HUBSPOT_VERSION = '2026-09';
const OBJECTS = `/crm/objects/${HUBSPOT_VERSION}`;
const CONTACT_PROPS = ['email', 'firstname', 'lastname', 'jobtitle', 'company', 'hubspot_owner_id', 'lifecyclestage'];
const COMPANY_PROPS = ['domain', 'name', 'hubspot_owner_id', 'lifecyclestage'];

export function hubspotClient(token: string) {
  return (method: string, path: string, body?: unknown) =>
    withRetry(() =>
      fetchJson(
        HUBSPOT_API + path,
        {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        `HubSpot ${method} ${path}`,
      ),
    );
}

/** Shared by both CRMs: lead status set and not New, or an activity after `sinceMs`. */
export function workedFrom(leadStatus: string | null | undefined, lastActivity: string | null | undefined, sinceMs: number): boolean {
  if (leadStatus && leadStatus !== 'NEW') return true;
  const at = lastActivity ? Date.parse(lastActivity) : NaN;
  return Number.isFinite(at) && at > sinceMs;
}

export function createHubspotCrm(token: string, portalId?: string): Crm {
  const call = hubspotClient(token);

  const searchOne = async (object: 'contacts' | 'companies', property: string, value: string, properties: string[]) => {
    const res = await call('POST', `${OBJECTS}/${object}/search`, {
      filterGroups: [{ filters: [{ propertyName: property, operator: 'EQ', value }] }],
      properties,
      limit: 1,
    });
    return res?.results?.[0] ?? null;
  };

  const toCompany = (r: any): CrmCompany => ({
    id: String(r.id),
    domain: r.properties.domain ?? '',
    name: r.properties.name ?? '',
    ownerId: r.properties.hubspot_owner_id || null,
    lifecycleStage: r.properties.lifecyclestage ?? '',
  });
  const toContact = (r: any): CrmContact => ({
    id: String(r.id),
    email: r.properties.email ?? '',
    ownerId: r.properties.hubspot_owner_id || null,
    properties: r.properties,
  });

  return {
    name: 'hubspot',
    async findContactByEmail(email) {
      const r = await searchOne('contacts', 'email', email.toLowerCase(), CONTACT_PROPS);
      return r ? toContact(r) : null;
    },
    async findCompanyByDomain(domain) {
      const r = await searchOne('companies', 'domain', domain.toLowerCase(), COMPANY_PROPS);
      return r ? toCompany(r) : null;
    },
    async createCompany({ name, domain, extra }) {
      // HubSpot's industry property only takes its own fixed values (COMPUTER_SOFTWARE...), so a
      // provider's free-text industry would be refused. Leave it out until there is a mapping.
      const { industry: _industry, ...rest } = extra ?? {};
      const clean = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== ''));
      const r = await call('POST', `${OBJECTS}/companies`, { properties: { ...clean, name, domain } });
      return toCompany(r);
    },
    async upsertContact({ existingId, properties }) {
      // HubSpot rejects empty strings on some properties; send only what we have.
      const clean = Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== ''));
      const r = existingId
        ? await call('PATCH', `${OBJECTS}/contacts/${existingId}`, { properties: clean })
        : await call('POST', `${OBJECTS}/contacts`, { properties: clean });
      return toContact(r);
    },
    async associate(contactId, companyId) {
      await call('PUT', `${OBJECTS}/contact/${contactId}/associations/default/company/${companyId}`);
    },
    async wasWorked(contactId, sinceMs) {
      // hs_lead_status: the rep moved it off New. notes_last_updated ("Last Activity Date"):
      // a call, email, meeting, note or task was logged.
      const r = await call('GET', `${OBJECTS}/contacts/${contactId}?properties=hs_lead_status,notes_last_updated`);
      const p = r?.properties ?? {};
      return workedFrom(p.hs_lead_status, p.notes_last_updated, sinceMs);
    },
    recordUrl(kind, id) {
      if (!portalId) return null;
      return `https://app.hubspot.com/contacts/${portalId}/record/${kind === 'contact' ? '0-1' : '0-2'}/${id}`;
    },
  };
}
