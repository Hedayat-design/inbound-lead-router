// What the pipeline needs from a CRM. HubSpot implements it for real; the memory
// version keeps the same behaviour in a local JSON file so the engine runs with no accounts.

export type CrmCompany = {
  id: string;
  domain: string;
  name: string;
  ownerId: string | null;
  /** "customer" for existing customers, otherwise lead/opportunity etc. */
  lifecycleStage: string;
  extra?: Record<string, string>;
};

export type CrmContact = {
  id: string;
  email: string;
  ownerId: string | null;
  properties: Record<string, string>;
};

export type Crm = {
  readonly name: string;
  findContactByEmail(email: string): Promise<CrmContact | null>;
  findCompanyByDomain(domain: string): Promise<CrmCompany | null>;
  /** extra: firmographics from enrichment, as CRM property names (numberofemployees, country...). */
  createCompany(input: { name: string; domain: string; extra?: Record<string, string> }): Promise<CrmCompany>;
  /** Creates the contact, or updates it when existingId is given. */
  upsertContact(input: { existingId?: string; properties: Record<string, string> }): Promise<CrmContact>;
  associate(contactId: string, companyId: string): Promise<void>;
  /** True once a rep has worked the contact since `sinceMs`: lead status moved off New, or an activity logged. */
  wasWorked(contactId: string, sinceMs: number): Promise<boolean>;
  /** A link a rep can click, or null when the CRM has no web UI (memory mode). */
  recordUrl(kind: 'contact' | 'company', id: string): string | null;
};
