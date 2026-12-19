// A rep takes a lead, as clicking "I've got it" would: lead status goes to In progress and the
// response-time clock stops. In HubSpot, changing Lead status or logging a call does the same.
//   npm run claim -- <submission_id>
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, sign } from '../src/signature.ts';

const id = process.argv[2];
if (!id) {
  console.error('Usage: npm run claim -- <submission_id>');
  process.exit(1);
}
const base = process.env.BASE_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const secret = process.env.WEBHOOK_SECRET || 'dev-secret-change-me';
const body = JSON.stringify({ submission_id: id });
const ts = String(Math.floor(Date.now() / 1000));
const res = await fetch(`${base}/leads/claim`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: sign(secret, ts, body), [TIMESTAMP_HEADER]: ts },
  body,
});
console.log(res.status, await res.text());
process.exitCode = res.ok ? 0 : 1;
