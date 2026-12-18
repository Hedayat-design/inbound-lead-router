// What enrichment knows about a company, and where each piece came from.

export const PROFILE_FIELDS = ['name', 'industry', 'employees', 'country', 'description', 'founded'] as const;
export type ProfileField = (typeof PROFILE_FIELDS)[number];

export type CompanyProfile = {
  domain: string;
  name?: string;
  industry?: string;
  /** Best single number for headcount. */
  employees?: number;
  /** ISO 3166-1 alpha-2, e.g. "GB". */
  country?: string;
  description?: string;
  founded?: number;
  /** Lowercase technology ids, e.g. "stripe", "segment". */
  tech: string[];
  /** Which provider supplied each field; tech lists every provider that added to it. */
  sources: Partial<Record<ProfileField | 'tech', string>>;
};

export type ProviderResult = Partial<Omit<CompanyProfile, 'domain' | 'sources'>>;

export type Provider = {
  name: string;
  /** Return false to skip this provider for a domain (the simulated vendor only knows .example). */
  handles?: (domain: string) => boolean;
  enrich: (domain: string, signal: AbortSignal) => Promise<ProviderResult | null>;
  timeoutMs: number;
  costPerCall: number;
  costPerMatch: number;
};

export type ProviderCall = {
  provider: string;
  outcome: 'hit' | 'miss' | 'error' | 'timeout';
  ms: number;
  costUsd: number;
  fieldsAdded: string[];
  error?: string;
};

export type EnrichmentResult = {
  profile: CompanyProfile;
  cached: boolean;
  complete: boolean;
  missing: ProfileField[];
  calls: ProviderCall[];
  costUsd: number;
  ms: number;
};
