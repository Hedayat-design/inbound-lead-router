// Wires the app from environment variables and starts listening.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from './app.ts';
import { createMemoryCrm } from './crm/memory.ts';
import { createHubspotCrm } from './crm/hubspot.ts';
import { createOutboxNotifier, createSlackNotifier } from './notify/slack.ts';
import { createStore } from './store.ts';
import { buildEnricher } from './enrich/index.ts';
import type { IcpConfig } from './score.ts';
import type { Team } from './pipeline.ts';

const root = join(import.meta.dirname, '..');
const dataDir = join(root, process.env.DATA_DIR ?? 'data');
const port = Number(process.env.PORT ?? 3000);
const crmMode = process.env.CRM_MODE ?? 'memory';
const secret = process.env.WEBHOOK_SECRET || 'dev-secret-change-me';

if (!process.env.WEBHOOK_SECRET) console.warn('WEBHOOK_SECRET not set, using the dev secret. Fine locally, never in production.');

const team: Team = JSON.parse(readFileSync(join(root, 'config/team.json'), 'utf8'));
const store = createStore(dataDir);

let crm;
if (crmMode === 'hubspot') {
  if (!process.env.HUBSPOT_TOKEN) throw new Error('CRM_MODE=hubspot needs HUBSPOT_TOKEN');
  crm = createHubspotCrm(process.env.HUBSPOT_TOKEN, process.env.HUBSPOT_PORTAL_ID);
} else {
  crm = createMemoryCrm(join(dataDir, 'crm.json'), join(root, 'fixtures/crm-seed.json'));
}

const notifier = process.env.SLACK_WEBHOOK_URL ? createSlackNotifier(process.env.SLACK_WEBHOOK_URL) : createOutboxNotifier(dataDir);

const enrichment = buildEnricher({ root, dataDir, env: process.env });
const icp: IcpConfig = JSON.parse(readFileSync(join(root, 'config/icp.json'), 'utf8'));

const app = createApp({
  enrich: enrichment.enrich,
  icp,
  crm,
  notifier,
  store,
  team,
  ownerKey: crm.name === 'hubspot' ? 'hubspot_owner_id' : 'id',
  webhookSecret: secret,
  publicDir: join(root, 'public'),
});

app.server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use: the router is probably already running in another terminal. Stop that one, or run with PORT=3001.`);
    process.exit(1);
  }
  throw err;
});

app.server.listen(port, () => {
  console.log(`Inbound router on http://localhost:${port}  (crm: ${crm.name}, alerts: ${notifier.name})`);
  console.log(`Enrichment: ${enrichment.active.join(' → ') || 'off'}${enrichment.skipped.length ? `  (skipped: ${enrichment.skipped.join(', ')})` : ''}`);
});

const shutdown = async () => {
  app.server.close();
  await app.drain();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
