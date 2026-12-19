// Checks the HubSpot and Slack settings in .env before you run the engine against them.
//   npm run connect            read-only checks, plus one test message to Slack
//   npm run connect -- --seed  also creates the score fields on contacts and Ratecairn's three
//                              existing accounts (fixtures/crm-seed.json), which proves write access
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError } from '../src/retry.ts';
import { HUBSPOT_VERSION, hubspotClient } from '../src/crm/hubspot.ts';
import type { Team } from '../src/pipeline.ts';

const root = join(import.meta.dirname, '..');
const seed = process.argv.includes('--seed');
const ok = (msg: string) => console.log(`  ✔ ${msg}`);
const bad = (msg: string) => console.log(`  ✘ ${msg}`);
let failures = 0;

function explain(err: unknown, scope: string): string {
  if (err instanceof HttpError) {
    if (err.status === 401) return 'HubSpot refused the key (401). Copy the service key again; check for spaces.';
    if (err.status === 403) return `The key is missing a scope (403). Add ${scope} to the service key.`;
    return err.message;
  }
  return (err as Error).message;
}

// ---------- Slack ----------
console.log('\nSlack');
const slackUrl = process.env.SLACK_WEBHOOK_URL;
if (!slackUrl) {
  console.log('  – SLACK_WEBHOOK_URL is empty, alerts go to data/outbox.jsonl');
} else if (!slackUrl.startsWith('https://hooks.slack.com/')) {
  bad('SLACK_WEBHOOK_URL should start with https://hooks.slack.com/');
  failures++;
} else {
  const res = await fetch(slackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: ':white_check_mark: Ratecairn inbound router is connected to this channel.' }),
  });
  if (res.ok) ok('Test message posted. Check the channel.');
  else {
    bad(`Slack answered ${res.status}: ${await res.text()}`);
    failures++;
  }
}

// ---------- HubSpot ----------
console.log('\nHubSpot');
const token = process.env.HUBSPOT_TOKEN;
if (process.env.CRM_MODE !== 'hubspot') console.log('  – CRM_MODE is not "hubspot", so the engine will still use the local CRM file');
if (!token) {
  console.log('  – HUBSPOT_TOKEN is empty, skipping');
} else {
  const call = hubspotClient(token);
  try {
    const acct = await call('GET', `/account-info/${HUBSPOT_VERSION}/details`);
    ok(`Key works. Account ${acct.portalId} (${acct.accountType}), data in ${acct.dataHostingLocation}`);
    const portal = process.env.HUBSPOT_PORTAL_ID;
    if (!portal) bad(`Set HUBSPOT_PORTAL_ID=${acct.portalId} in .env so alerts get an "Open in CRM" button`);
    else if (portal !== String(acct.portalId)) bad(`HUBSPOT_PORTAL_ID is ${portal} but the key belongs to ${acct.portalId}`);
    else ok('HUBSPOT_PORTAL_ID matches');
  } catch (err) {
    bad(explain(err, 'account access'));
    failures++;
  }

  for (const [object, scope] of [['contacts', 'crm.objects.contacts.read'], ['companies', 'crm.objects.companies.read']]) {
    try {
      await call('GET', `/crm/objects/${HUBSPOT_VERSION}/${object}?limit=1`);
      ok(`Can read ${object}`);
    } catch (err) {
      bad(explain(err, scope));
      failures++;
    }
  }

  const team: Team = JSON.parse(readFileSync(join(root, 'config/team.json'), 'utf8'));
  try {
    const owners = (await call('GET', `/crm/owners/${HUBSPOT_VERSION}?limit=100`)).results ?? [];
    ok(`${owners.length} owner(s) in this account:`);
    for (const o of owners) console.log(`      ${o.id}  ${[o.firstName, o.lastName].filter(Boolean).join(' ') || '(no name)'}  ${o.email ?? ''}`);
    const mapped = team.reps.filter((r) => r.hubspot_owner_id);
    const unknown = mapped.filter((r) => !owners.some((o: any) => String(o.id) === String(r.hubspot_owner_id)));
    if (!mapped.length) console.log('      No rep in config/team.json has a hubspot_owner_id yet. Leads still route and alert by name; the HubSpot owner field stays empty.');
    for (const r of unknown) bad(`${r.name}'s hubspot_owner_id ${r.hubspot_owner_id} is not an owner in this account`);
  } catch (err) {
    bad(explain(err, 'crm.objects.owners.read'));
    failures++;
  }

  if (seed) {
    console.log('\nScore fields on contacts');
    const tiers = JSON.parse(readFileSync(join(root, 'config/icp.json'), 'utf8')).tiers.map((t: { tier: string }) => t.tier).concat('Disqualified');
    const fields = [
      { name: 'inbound_score', label: 'Inbound score', type: 'number', fieldType: 'number' },
      {
        name: 'inbound_tier',
        label: 'Inbound tier',
        type: 'enumeration',
        fieldType: 'select',
        options: tiers.map((t: string, i: number) => ({ label: t, value: t, displayOrder: i, hidden: false })),
      },
      { name: 'inbound_score_reasons', label: 'Inbound score reasons', type: 'string', fieldType: 'textarea' },
    ];
    for (const f of fields) {
      try {
        await call('POST', `/crm/properties/${HUBSPOT_VERSION}/contacts`, { groupName: 'contactinformation', description: 'Set by the inbound router from config/icp.json', ...f });
        ok(`Created ${f.label}`);
      } catch (err) {
        if (err instanceof HttpError && err.status === 409) ok(`${f.label} already there`);
        else {
          bad(explain(err, 'crm.schemas.contacts.write'));
          failures++;
        }
      }
    }
    console.log('\nSeeding Ratecairn\'s existing accounts');
    const db = JSON.parse(readFileSync(join(root, 'fixtures/crm-seed.json'), 'utf8'));
    const ownerFor = (repId: string | null) => team.reps.find((r) => r.id === repId)?.hubspot_owner_id ?? undefined;
    const ids = new Map<string, string>();
    try {
      for (const c of db.companies) {
        const found = await call('POST', `/crm/objects/${HUBSPOT_VERSION}/companies/search`, {
          filterGroups: [{ filters: [{ propertyName: 'domain', operator: 'EQ', value: c.domain }] }],
          limit: 1,
        });
        let id = found?.results?.[0]?.id;
        if (id) ok(`${c.name} already there (${id})`);
        else {
          const props: Record<string, string> = { name: c.name, domain: c.domain, lifecyclestage: c.lifecycleStage };
          const owner = ownerFor(c.ownerId);
          if (owner) props.hubspot_owner_id = owner;
          id = (await call('POST', `/crm/objects/${HUBSPOT_VERSION}/companies`, { properties: props })).id;
          ok(`Created ${c.name} as ${c.lifecycleStage}${owner ? '' : ' (no owner: map the rep in team.json first)'}`);
        }
        ids.set(c.id, String(id));
      }
      for (const ct of db.contacts) {
        const found = await call('POST', `/crm/objects/${HUBSPOT_VERSION}/contacts/search`, {
          filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: ct.email }] }],
          limit: 1,
        });
        let id = found?.results?.[0]?.id;
        if (id) ok(`${ct.email} already there (${id})`);
        else {
          const { hubspot_owner_id: _o, ...props } = ct.properties;
          const owner = ownerFor(ct.ownerId);
          if (owner) props.hubspot_owner_id = owner;
          id = (await call('POST', `/crm/objects/${HUBSPOT_VERSION}/contacts`, { properties: props })).id;
          ok(`Created contact ${ct.email}`);
        }
        const link = db.associations.find((a: any) => a.contactId === ct.id);
        if (link && ids.get(link.companyId)) {
          await call('PUT', `/crm/objects/${HUBSPOT_VERSION}/contact/${id}/associations/default/company/${ids.get(link.companyId)}`);
          ok('Linked it to its company');
        }
      }
    } catch (err) {
      bad(explain(err, 'crm.objects.companies.write and crm.objects.contacts.write'));
      failures++;
    }
  }
}

const nothingSet = !process.env.SLACK_WEBHOOK_URL && !process.env.HUBSPOT_TOKEN;
if (failures) console.log(`\n${failures} problem(s) to fix.\n`);
else if (nothingSet) console.log('\nNo keys found. Create .env from .env.example and fill it in (see docs/setup.md).\n');
else console.log('\nAll set.\n');
// exitCode, not process.exit(): exiting while fetch sockets close trips a libuv assertion on Windows.
process.exitCode = failures || nothingSet ? 1 : 0;
