// Technology names in one spelling, so "Stripe", "Stripe Billing" and js.stripe.com all count as "stripe".

const ALIASES: Array<[RegExp, string]> = [
  [/stripe/, 'stripe'],
  [/chargebee/, 'chargebee'],
  [/zuora/, 'zuora'],
  [/recurly/, 'recurly'],
  [/segment/, 'segment'],
  [/snowflake/, 'snowflake'],
  [/bigquery/, 'bigquery'],
  [/salesforce|pardot/, 'salesforce'],
  [/hubspot/, 'hubspot'],
  [/intercom/, 'intercom'],
  [/google tag manager|googletagmanager/, 'google-tag-manager'],
  [/^google analytics|google-analytics/, 'google-analytics'],
  [/marketo/, 'marketo'],
  [/shopify/, 'shopify'],
  [/wordpress/, 'wordpress'],
  [/webflow/, 'webflow'],
];

export function normalizeTech(name: string): string {
  const n = name.trim().toLowerCase();
  for (const [re, id] of ALIASES) if (re.test(n)) return id;
  return n.replace(/\s+/g, '-');
}

// Script and asset hosts that give a tool away in a page's HTML.
const SIGNATURES: Array<[RegExp, string]> = [
  [/js\.stripe\.com/, 'stripe'],
  [/js\.chargebee\.com|chargebee\.com\/v2\/chargebee\.js/, 'chargebee'],
  [/cdn\.segment\.(com|io)|analytics\.js\/v1/, 'segment'],
  [/js\.hs-scripts\.com|js\.hsforms\.net|js\.hs-analytics\.net/, 'hubspot'],
  // Not plain salesforce.com: plenty of sites link to it without using it.
  [/pi\.pardot\.com|\.my\.salesforce\.com|salesforce-sites\.com|force\.com\/servlet\/servlet\.WebToLead/, 'salesforce'],
  [/widget\.intercom\.io|js\.intercomcdn\.com/, 'intercom'],
  [/googletagmanager\.com\/gtm\.js/, 'google-tag-manager'],
  [/munchkin\.marketo\.net/, 'marketo'],
  [/cdn\.shopify\.com/, 'shopify'],
  [/wp-content\//, 'wordpress'],
  [/assets\.website-files\.com|webflow\.js/, 'webflow'],
];

export function detectTech(html: string): string[] {
  return SIGNATURES.filter(([re]) => re.test(html)).map(([, id]) => id);
}
