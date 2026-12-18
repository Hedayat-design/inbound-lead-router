// Sends fixture leads to the running server as a form provider would: signed, one POST each.
//   npm run send              every fixture
//   npm run send -- fx-001    just one
//   npm run send -- fx-001 --twice   same submission twice, to see the duplicate guard
//   npm run send -- --fresh   new submission ids, so leads already sent are processed again
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, sign } from '../src/signature.ts';

const root = join(import.meta.dirname, '..');
const base = process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const secret = process.env.WEBHOOK_SECRET || 'dev-secret-change-me';
const args = process.argv.slice(2);
const twice = args.includes('--twice');
const fresh = args.includes('--fresh');
const ids = args.filter((a) => !a.startsWith('--'));

const fixtures: Record<string, string>[] = JSON.parse(readFileSync(join(root, 'fixtures/leads.json'), 'utf8'));
const chosen = ids.length ? fixtures.filter((f) => ids.includes(f.submission_id)) : fixtures;
if (!chosen.length) {
  console.error(`No fixture matches ${ids.join(', ')}`);
  process.exit(1);
}

for (const fixture of chosen) {
  const { _case, ...lead } = fixture;
  if (fresh) lead.submission_id = `${lead.submission_id}-${Date.now().toString(36)}`;
  const body = JSON.stringify(lead);
  for (let i = 0; i < (twice ? 2 : 1); i++) {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await fetch(`${base}/webhook/inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: sign(secret, ts, body), [TIMESTAMP_HEADER]: ts },
      body,
    });
    console.log(`${lead.submission_id}  ${res.status}  ${await res.text()}  (${_case})`);
  }
}
