// HubSpot CRM v3 adapter (contacts, companies) with v4 default associations.
// Meant for a free HubSpot developer test account, using a private app token with
// crm.objects.contacts.read/write and crm.objects.companies.read/write scopes.
import { fetchJson, withRetry } from '../retry.ts';
import type { Crm, CrmCompany, CrmContact } from './types.ts';

const API = 'https://api.hubapi.com';
const CONTACT_PROPS = ['email', 'firstname', 'lastname', 'jobtitle', 'company', 'hubspot_owner_id', 'lifecyclestage'];
const COMPANY_PROPS = ['domain', 'name', 'hubspot_owner_id', 'lifecyclestage'];

export function createHubspotCrm(token: string, portalId?: string): Crm {
  const call = (method: string, path: string, body?: unknown, label = `HubSpot ${method} ${path}`) =>
    withRetry(() =>
      fetchJson(
        API + path,
        {
          method,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        label,
      ),
    );

  const searchOne = async (object: 'contacts' | 'companies', property: string, value: string, properties: string[]) => {
    const res = await call('POST', `/crm/v3/objects/${object}/search`, {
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
    async createCompany({ name, domain }) {
      const r = await call('POST', '/crm/v3/objects/companies', { properties: { name, domain } });
      return toCompany(r);
    },
    async upsertContact({ existingId, properties }) {
      const clean = Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== ''));
      const r = existingId
        ? await call('PATCH', `/crm/v3/objects/contacts/${existingId}`, { properties: clean })
        : await call('POST', '/crm/v3/objects/contacts', { properties: clean });
      return toContact(r);
    },
    async associate(contactId, companyId) {
      await call('PUT', `/crm/v4/objects/contact/${contactId}/associations/default/company/${companyId}`);
    },
    recordUrl(kind, id) {
      if (!portalId) return null;
      const type = kind === 'contact' ? '0-1' : '0-2';
      return `https://app.hubspot.com/contacts/${portalId}/record/${type}/${id}`;
    },
  };
}
