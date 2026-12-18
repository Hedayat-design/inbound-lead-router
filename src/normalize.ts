// Turns a raw form submission into a clean lead, or says exactly what is wrong with it.

export const FORM_TYPES = ['demo_request', 'trial_signup', 'content_download'] as const;
export type FormType = (typeof FORM_TYPES)[number];

export type RawSubmission = {
  submission_id: string;
  submitted_at: string;
  form: FormType;
  email: string;
  first_name: string;
  last_name: string;
  job_title?: string;
  company?: string;
  website?: string;
  country?: string;
  employees?: string;
  message?: string;
  utm_source?: string;
  utm_campaign?: string;
};

export type Lead = {
  submissionId: string;
  submittedAt: string;
  form: FormType;
  email: string;
  emailDomain: string;
  /** The company's registrable domain, from a work email or the website field. Null when unknown. */
  companyDomain: string | null;
  isFreeEmail: boolean;
  isDisposable: boolean;
  firstName: string;
  lastName: string;
  fullName: string;
  jobTitle: string;
  company: string;
  country: string;
  employeesStated: string;
  message: string;
  utmSource: string;
  utmCampaign: string;
};

const FREE_EMAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.co.in', 'hotmail.com', 'hotmail.co.uk',
  'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
  'gmx.de', 'gmx.net', 'web.de', 'mail.com', 'yandex.com', 'zoho.com', 'rediffmail.com', 'fastmail.com',
]);

const DISPOSABLE_EMAIL = new Set([
  'mailinator.com', 'guerrillamail.com', '10minutemail.com', 'temp-mail.org', 'yopmail.com',
  'trashmail.com', 'sharklasers.com', 'getnada.com', 'dispostable.com', 'maildrop.cc',
]);

// Second-level suffixes where the registrable domain has three labels (acme.co.uk).
const TWO_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'co.in', 'net.in', 'org.in', 'com.au', 'net.au', 'co.nz',
  'co.jp', 'com.br', 'com.mx', 'com.sg', 'co.za', 'com.tr',
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function validate(input: unknown): { ok: true; value: RawSubmission } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (typeof input !== 'object' || input === null) return { ok: false, errors: ['body must be a JSON object'] };
  const r = input as Record<string, unknown>;
  const str = (k: string) => (typeof r[k] === 'string' ? (r[k] as string).trim() : '');

  for (const k of ['submission_id', 'submitted_at', 'form', 'email', 'first_name', 'last_name']) {
    if (!str(k)) errors.push(`${k} is required`);
  }
  if (str('email') && !EMAIL_RE.test(str('email'))) errors.push('email is not a valid address');
  if (str('form') && !(FORM_TYPES as readonly string[]).includes(str('form'))) {
    errors.push(`form must be one of ${FORM_TYPES.join(', ')}`);
  }
  if (str('submitted_at') && Number.isNaN(Date.parse(str('submitted_at')))) errors.push('submitted_at is not a date');
  for (const [k, v] of Object.entries(r)) {
    if (v !== undefined && v !== null && typeof v !== 'string') errors.push(`${k} must be a string`);
    else if (typeof v === 'string' && v.length > 2000) errors.push(`${k} is too long`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: r as RawSubmission };
}

/** acme.com from "eu.mail.acme.com", acme.co.uk from "shop.acme.co.uk". */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return TWO_PART_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

/** Accepts "https://www.acme.com/pricing", "acme.com", "www.acme.com". */
export function domainFromWebsite(website: string): string | null {
  const w = website.trim();
  if (!w) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(w) ? w : `https://${w}`).hostname;
    return host.includes('.') ? registrableDomain(host) : null;
  } catch {
    return null;
  }
}

function cleanName(s: string): string {
  const t = s.trim().replace(/\s+/g, ' ');
  // Fix ALL CAPS or all lower case; leave mixed case alone (McDonald, van der Berg).
  if (t === t.toUpperCase() || t === t.toLowerCase()) {
    return t.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
  }
  return t;
}

export function normalize(raw: RawSubmission): Lead {
  const email = raw.email.trim().toLowerCase();
  const emailDomain = email.split('@')[1];
  const emailRoot = registrableDomain(emailDomain);
  const isFreeEmail = FREE_EMAIL.has(emailDomain);
  const isDisposable = DISPOSABLE_EMAIL.has(emailDomain);
  const websiteDomain = domainFromWebsite(raw.website ?? '');
  const companyDomain = isFreeEmail || isDisposable ? websiteDomain : emailRoot;

  const firstName = cleanName(raw.first_name);
  const lastName = cleanName(raw.last_name);
  return {
    submissionId: raw.submission_id.trim(),
    submittedAt: new Date(raw.submitted_at).toISOString(),
    form: raw.form,
    email,
    emailDomain,
    companyDomain,
    isFreeEmail,
    isDisposable,
    firstName,
    lastName,
    fullName: `${firstName} ${lastName}`.trim(),
    jobTitle: (raw.job_title ?? '').trim().replace(/\s+/g, ' '),
    company: (raw.company ?? '').trim().replace(/\s+/g, ' '),
    country: (raw.country ?? '').trim().toUpperCase(),
    employeesStated: (raw.employees ?? '').trim(),
    message: (raw.message ?? '').trim(),
    utmSource: (raw.utm_source ?? '').trim(),
    utmCampaign: (raw.utm_campaign ?? '').trim(),
  };
}
