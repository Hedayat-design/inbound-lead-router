// Builds the rep alert as Slack Block Kit and posts it to an incoming webhook.
// With no webhook URL it writes the message to data/outbox.jsonl instead (dry run).
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, withRetry } from '../retry.ts';
import type { Lead } from '../normalize.ts';

export type Alert = {
  lead: Lead;
  ownerName: string;
  ownerSlackId: string | null;
  routeReason: string;
  flags: string[];
  contactUrl: string | null;
  isNewContact: boolean;
  receivedToAlertMs: number;
  /** One line about the company from enrichment, e.g. "B2B SaaS · ~310 employees · GB". */
  companySummary?: string;
  /** Where that line came from, e.g. "vendor-sim, website · cached". */
  enrichmentNote?: string;
  /** "Tier A · 85/100" or "Disqualified: ...". */
  scoreHeadline?: string;
  /** "+20 100-500 employees..." lines, plus what was not known. */
  scoreReasons?: string[];
  /** Set on follow-ups from the response-time check. */
  notice?: 'Reassigned' | 'Escalated';
};

export type Notifier = { readonly name: string; send(alert: Alert): Promise<void> };

const FORM_LABEL: Record<string, string> = {
  demo_request: 'Demo request',
  trial_signup: 'Trial signup',
  content_download: 'Content download',
};

export function buildSlackMessage(a: Alert): { text: string; blocks: unknown[] } {
  const { lead } = a;
  const who = a.ownerSlackId ? `<@${a.ownerSlackId}>` : a.ownerName;
  const companyLine = lead.company || lead.companyDomain || 'Unknown company';
  const text = `${a.notice ? `${a.notice === 'Escalated' ? ':rotating_light:' : ':repeat:'} ${a.notice}: ` : ''}${a.scoreHeadline ? `[${a.scoreHeadline}] ` : ''}${FORM_LABEL[lead.form]}: ${lead.fullName}, ${companyLine} → ${a.ownerName}`;
  const field = (label: string, value: string) => ({ type: 'mrkdwn', text: `*${label}*\n${value || '—'}` });

  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `${a.notice ? `${a.notice}: ` : ''}${FORM_LABEL[lead.form]}: ${lead.fullName}`.slice(0, 150) } },
    {
      type: 'section',
      fields: [
        field('Company', `${companyLine}${lead.companyDomain ? ` (${lead.companyDomain})` : ''}`),
        field('Title', lead.jobTitle),
        field('Email', lead.email),
        field('Country', lead.country),
        field('Owner', who),
        field('Why this owner', a.routeReason),
      ],
    },
  ];
  if (a.scoreHeadline) {
    const lines = [`*${a.scoreHeadline}*`, ...(a.scoreReasons ?? []).slice(0, 8)];
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } });
  }
  if (a.companySummary) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `:office: ${a.companySummary}` } });
  }
  if (lead.message) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `> ${lead.message.slice(0, 500).replace(/\n/g, '\n> ')}` } });
  }
  if (a.flags.length) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: a.flags.map((f) => `:warning: ${f}`).join('\n') } });
  }
  if (a.contactUrl) {
    blocks.push({
      type: 'actions',
      elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open in CRM' }, url: a.contactUrl, style: 'primary' }],
    });
  }
  blocks.push({
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: `${a.isNewContact ? 'New contact' : 'Existing contact, updated'} · alerted ${(a.receivedToAlertMs / 1000).toFixed(1)}s after submit · ${lead.submissionId}${a.enrichmentNote ? ` · enriched by ${a.enrichmentNote}` : ''}`,
      },
    ],
  });
  return { text, blocks };
}

export function createSlackNotifier(webhookUrl: string): Notifier {
  return {
    name: 'slack',
    async send(alert) {
      const message = buildSlackMessage(alert);
      await withRetry(async () => {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(message),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new HttpError(res.status, await res.text(), 'Slack webhook');
      });
    },
  };
}

export function createOutboxNotifier(dir: string): Notifier {
  mkdirSync(dir, { recursive: true });
  return {
    name: 'outbox',
    async send(alert) {
      const message = buildSlackMessage(alert);
      appendFileSync(join(dir, 'outbox.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...message }) + '\n');
      console.log(`[slack dry run] ${message.text}`);
    },
  };
}
