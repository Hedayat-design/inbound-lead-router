// A CRM in a JSON file. Seeded with a few existing accounts so the "already a customer"
// and "account already owned" paths can be exercised before a HubSpot sandbox exists.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { Crm, CrmCompany, CrmContact } from './types.ts';
import { workedFrom } from './hubspot.ts';

type Db = { companies: CrmCompany[]; contacts: CrmContact[]; associations: { contactId: string; companyId: string }[] };

export function createMemoryCrm(path: string, seedPath?: string): Crm & { snapshot(): Db } {
  let db: Db;
  if (existsSync(path)) db = JSON.parse(readFileSync(path, 'utf8'));
  else if (seedPath && existsSync(seedPath)) db = JSON.parse(readFileSync(seedPath, 'utf8'));
  else db = { companies: [], contacts: [], associations: [] };
  db.associations ??= [];
  const save = () => writeFileSync(path, JSON.stringify(db, null, 2));

  return {
    name: 'memory',
    snapshot: () => structuredClone(db),
    async findContactByEmail(email) {
      return db.contacts.find((c) => c.email === email.toLowerCase()) ?? null;
    },
    async findCompanyByDomain(domain) {
      return db.companies.find((c) => c.domain === domain.toLowerCase()) ?? null;
    },
    async createCompany({ name, domain, extra }) {
      const company: CrmCompany = { id: `co_${randomUUID().slice(0, 8)}`, name, domain, ownerId: null, lifecycleStage: 'lead', ...(extra ? { extra } : {}) };
      db.companies.push(company);
      save();
      return company;
    },
    async upsertContact({ existingId, properties }) {
      const existing = existingId ? db.contacts.find((c) => c.id === existingId) : undefined;
      if (existing) {
        existing.properties = { ...existing.properties, ...properties };
        if (properties.hubspot_owner_id) existing.ownerId = properties.hubspot_owner_id;
        save();
        return existing;
      }
      const contact: CrmContact = {
        id: `ct_${randomUUID().slice(0, 8)}`,
        email: properties.email,
        ownerId: properties.hubspot_owner_id || null,
        properties,
      };
      db.contacts.push(contact);
      save();
      return contact;
    },
    async associate(contactId, companyId) {
      if (!db.associations.some((a) => a.contactId === contactId && a.companyId === companyId)) {
        db.associations.push({ contactId, companyId });
        save();
      }
    },
    async wasWorked(contactId, sinceMs) {
      const c = db.contacts.find((x) => x.id === contactId);
      return !!c && workedFrom(c.properties.hs_lead_status, c.properties.notes_last_updated, sinceMs);
    },
    recordUrl: () => null,
  };
}
