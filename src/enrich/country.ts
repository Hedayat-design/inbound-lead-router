// Turns the country names and domain endings that providers return into ISO 3166-1 alpha-2 codes,
// the form config/icp.json uses.

const NAMES: Record<string, string> = {
  'united states': 'US', usa: 'US', 'united states of america': 'US', us: 'US',
  canada: 'CA', 'united kingdom': 'GB', uk: 'GB', 'great britain': 'GB', england: 'GB', scotland: 'GB', wales: 'GB',
  ireland: 'IE', germany: 'DE', deutschland: 'DE', france: 'FR', netherlands: 'NL', 'the netherlands': 'NL',
  sweden: 'SE', denmark: 'DK', finland: 'FI', norway: 'NO', spain: 'ES', italy: 'IT', switzerland: 'CH',
  austria: 'AT', belgium: 'BE', poland: 'PL', portugal: 'PT', india: 'IN', australia: 'AU', 'new zealand': 'NZ',
  singapore: 'SG', japan: 'JP', brazil: 'BR', mexico: 'MX', israel: 'IL', 'united arab emirates': 'AE',
  estonia: 'EE', 'czech republic': 'CZ', czechia: 'CZ', romania: 'RO', ukraine: 'UA', 'south africa': 'ZA',
  china: 'CN', 'hong kong': 'HK', 'south korea': 'KR', indonesia: 'ID', nigeria: 'NG', kenya: 'KE',
};

/** "united states", "United Kingdom", "gb", "GB" → "US" / "GB". Unknown → undefined. */
export function countryCode(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim().toLowerCase();
  if (/^[a-z]{2}$/.test(v)) return v === 'uk' ? 'GB' : v.toUpperCase();
  return NAMES[v];
}

// Country-code endings that say where a company is. .io, .ai, .co and .me are left out on purpose:
// startups everywhere use them.
const TLD: Record<string, string> = {
  uk: 'GB', ie: 'IE', de: 'DE', fr: 'FR', nl: 'NL', se: 'SE', dk: 'DK', fi: 'FI', no: 'NO', es: 'ES', it: 'IT',
  ch: 'CH', at: 'AT', be: 'BE', pl: 'PL', pt: 'PT', in: 'IN', ca: 'CA', au: 'AU', nz: 'NZ', sg: 'SG', jp: 'JP',
  br: 'BR', mx: 'MX', il: 'IL', ee: 'EE', cz: 'CZ', za: 'ZA',
};

export function countryFromDomain(domain: string): string | undefined {
  return TLD[domain.split('.').pop() ?? ''];
}
