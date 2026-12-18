# Inbound router

An inbound lead engine for a B2B SaaS company: a form submission goes in, and
the right rep gets an alert in Slack within seconds, with the lead already
matched against the CRM and the reason it was routed to them.

The client is **Ratecairn**, a fictional usage-based billing platform. Its
brief, ICP and sales team are in [`client/ratecairn.md`](client/ratecairn.md).
Every company, person and domain in this repo is invented. Domains use the
reserved `.example` suffix.

## Status

| Step | What | State |
|---|---|---|
| 1 | Signed webhook, normalize, CRM match and write, owner alert, timing log | **Done** |
| 2 | Enrichment waterfall (firmographics, technographics), cached by domain, source kept per field | Next |
| 3 | Scoring from [`config/icp.json`](config/icp.json): fit + persona + intent, disqualifiers, tiers with reasons | Planned |
| 4 | Region and tier routing, round robin that skips reps who are out, reassign after 15 minutes untouched | Planned |
| 5 | Dashboard: speed-to-lead, enrichment hit rate, cost per lead | Planned |

## How it works now

```
Form ──► POST /webhook/inbound
           verify HMAC signature + timestamp (replays older than 5 min refused)
           validate (422 with every reason)          normalize
           duplicate submission? ──► 200, nothing processed again
           202 accepted, rest runs in the background
  ──► match   contact by email, account by registrable domain
  ──► route   existing customer → their CSM
              account already owned → that owner
              contact already owned → that owner
              otherwise → inbound queue
  ──► write   create company if new, create or update contact, associate
  ──► alert   Slack message to the owner: company, title, why them, flags
  ──► log     data/events.jsonl, with milliseconds per stage
```

Things handled on purpose:

- **Matching on domain, not company name.** `felix@eu.brightmeter.example`
  and `brightmeter.example` are the same account; `finance.acme.co.uk` is
  `acme.co.uk`.
- **Personal emails.** Gmail/Outlook addresses are not treated as a company.
  The website field is used instead when given, and the alert says so.
- **Existing customers** go to customer success, not back into new business.
- **Returning contacts** are updated, not duplicated, and keep their owner.
- **The prospect never sees internal data.** Alerts go to reps only.
- **Failures don't vanish.** A lead that errors after being accepted goes to
  `data/dead-letter.jsonl` with its full submission, ready to replay.

## Run it

Needs Node 24 or newer. There are no dependencies to install.

```
npm test          # 20 tests: normalization, signatures, end to end over HTTP
npm start         # http://localhost:3000 serves the Ratecairn demo form
npm run send      # in a second terminal: sends every fixture lead, signed
```

With no configuration it runs fully local: the CRM is a JSON file
(`data/crm.json`, seeded from `fixtures/crm-seed.json`) and Slack messages are
written to `data/outbox.jsonl`. Delete `data/` to start over.

To use real systems, copy `.env.example` to `.env` and set:

- `SLACK_WEBHOOK_URL`: a Slack incoming webhook
- `CRM_MODE=hubspot`, `HUBSPOT_TOKEN`, `HUBSPOT_PORTAL_ID`: a private app
  token from a free HubSpot developer test account, with contacts and
  companies read/write scopes. Then put each rep's HubSpot owner id in
  `config/team.json`.

The HubSpot adapter is written against the CRM v3 objects API and v4
associations but **has not yet been run against a real account**.

## Layout

```
client/ratecairn.md      the fictional client: company, ICP, personas, team
config/icp.json          scoring rules (used from step 3)
config/team.json         reps, pools, default owner
src/app.ts               HTTP routes, 202-then-process, in-flight tracking
src/pipeline.ts          match, route, write, alert, log
src/normalize.ts         validation, email and domain cleanup
src/signature.ts         HMAC signing and verification
src/crm/                 HubSpot adapter and the local JSON stand-in
src/notify/slack.ts      Block Kit alert, webhook or local outbox
fixtures/                seed CRM and test leads, one per edge case
public/index.html        the client's demo request page
```
