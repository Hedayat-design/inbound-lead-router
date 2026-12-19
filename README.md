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
| 2 | Enrichment waterfall (firmographics, technographics), cached by domain, source kept per field | **Done** |
| 3 | Scoring from [`config/icp.json`](config/icp.json): fit + persona + intent, disqualifiers, tiers with reasons | **Done** |
| 4 | Region and tier routing, round robin that skips reps who are out, reassign after 15 minutes untouched | **Done** |
| 5 | Dashboard: speed-to-lead, enrichment hit rate, cost per lead | **Done** |

## How it works now

```
Form ──► POST /webhook/inbound
           verify HMAC signature + timestamp (replays older than 5 min refused)
           validate (422 with every reason)          normalize
           duplicate submission? ──► 200, nothing processed again
           202 accepted, rest runs in the background
  ──► match   contact by email, account by registrable domain
  ──► enrich  company by domain: cache, then providers in order until
              industry, headcount and country are known
  ──► score   fit + persona + intent from config/icp.json, disqualifiers,
              tier A / B / C, a reason for every point
  ──► route   disqualified → nobody (saved, no rep pinged)
              existing customer → their CSM
              account or contact already owned → that owner, unless out of office
              tier A/B → AE pool for the country, tier C → SDR, round robin
  ──► clock   round-robin leads must be worked within 15 minutes, or they move on
  ──► write   create company if new, create or update contact, associate
  ──► alert   Slack message to the owner: tier and reasons, company, why them, flags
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

## Enrichment

Providers run in the order set in [`config/enrichment.json`](config/enrichment.json),
cheapest first, and the run stops as soon as industry, headcount and country
are known, so a paid lookup only happens when the free ones fall short.

| Provider | Cost | What it gives | Needs |
|---|---|---|---|
| `website` | free | name, description, tech from script tags; headcount, founding year and country only when the page states them in structured data | nothing |
| `vendor-sim` | free | made-up data for the fictional `.example` companies, so the demo works without keys; never answers for a real domain | nothing |
| `pdl` | per match (a miss is free) | industry, headcount, country, description | `PDL_API_KEY` |
| `apollo` | per company looked up | industry, headcount, country, tech | `APOLLO_API_KEY` |

- **One answer per field, with its source.** The first provider to answer a
  field wins and later ones can't overwrite it. The event log records which
  provider gave each field, how long each call took, and what it cost.
- **The website reader doesn't guess.** It won't infer industry from marketing
  copy, because a weak guess would stop the waterfall before a paid provider
  could answer properly.
- **Cached by domain.** The second lead from a company costs nothing. A
  complete result is kept for 30 days, an incomplete one for 3. A run where
  every provider failed is not cached, because that was an outage, not an
  answer.
- **It never holds up a lead.** Each provider has its own timeout, the whole
  run has an 8-second budget, and if enrichment fails the lead is still
  written and alerted, with a flag saying so.
- **Lead-supplied domains can't reach inside.** The website reader checks
  every address after DNS and on every redirect, and refuses private,
  loopback and cloud-metadata addresses, other ports and other schemes.
- **HubSpot's industry field is left alone.** It only accepts HubSpot's own
  fixed list, so free-text industries are kept in the event log and memory
  CRM until there is a mapping. Headcount, country, description and founding
  year are written to the company.

PDL and Apollo are written against their current docs and tested with faked
responses, but **neither has been called with a real key yet**. The prices in
`config/enrichment.json` are placeholders for reporting cost per lead.

## Scoring

Rules live in [`config/icp.json`](config/icp.json), not in code, so the client
can change them without a deploy. A lead scores out of 100:

| Part | Max | From |
|---|---|---|
| Fit | 50 | headcount band, industry, sold-into country, tools in the stack |
| Persona | 30 | job title (whole words, so "Director" is not "CTO"; the best rule wins) |
| Intent | 20 | which form: demo 20, trial 12, content 4 |

Tier A is 70 and up, B 45 and up, C below. Any disqualifier (competitor
domain, agency, B2C, under 20 or over 5,000 staff, student, disposable email)
makes the tier "Disqualified" but keeps the score, so the reason is visible.

- **Every point has a reason**, e.g. `+20 100-500 employees, the sweet spot`.
  The reasons go on the Slack alert, the event log and the contact.
- **Missing data is not a bad fit.** Unknown headcount is not "too small"; it
  scores nothing and is listed as not known, so a C from missing data can be
  told apart from a C from a poor fit.
- **The form fills gaps, marked as such.** If enrichment found no headcount or
  country, the form's answer is used and the reason says "(as stated on the
  form)". Enrichment wins when both exist.
- **In the CRM** the score goes on three contact fields: `inbound_score`,
  `inbound_tier`, `inbound_score_reasons`. In HubSpot,
  `npm run connect -- --seed` creates them.

The sample leads come out as: Tessellate A 100, Quillstack A 94 (an existing
customer, still routed to its CSM), Harbourline A 78, Brightmeter A 74,
Northgate B 69, Lattice Ledger B 63, the student and the disposable email
Disqualified.

## Routing and speed-to-lead

Rules live in [`config/routing.json`](config/routing.json) and
[`config/team.json`](config/team.json).

| Lead | Goes to |
|---|---|
| Disqualified | Nobody. Saved in the CRM with its reasons; no rep is pinged |
| Existing customer | Their CSM |
| Account or contact already owned | That owner (account owners keep their accounts) |
| Tier A or B | The AE pool for the company's country: `ae_na` (US, CA), `ae_eu` (UK and Europe), `ae_in` (India) |
| Tier C, or a country outside every region | The SDR pool |

- **Round robin** within the pool, remembered across restarts, skipping anyone
  marked `out_of_office` in `team.json`. If an owner is out, the lead goes to
  the pool and the reason says who was out. If the whole pool is out, it goes
  to the SDR. If nobody at all is available, it is posted to the channel as
  Unassigned, not dropped.
- **15-minute response time.** A lead handed out by round robin starts with
  Lead status *New*. If the rep hasn't moved it off New or logged an activity
  (a call, email, meeting, note or task, HubSpot's Last Activity Date) within
  15 minutes, it goes to the next rep in the pool, then the SDR, with a new
  owner in the CRM and a *Reassigned* alert. After two reassignments it is
  *Escalated* to the channel instead of being passed around forever.
- **Account owners are never overruled by the clock.** Only leads given out by
  round robin can be reassigned.
- **Claiming a lead.** In HubSpot a rep just changes Lead status or logs a
  call. Locally, `npm run claim -- <submission_id>` does the same through a
  signed `POST /leads/claim`.

To see a reassignment without waiting 15 minutes:

```powershell
$env:SLA_MINUTES='0.1'; $env:SLA_CHECK_SECONDS='2'; npm start
```

(On macOS or Linux: `SLA_MINUTES=0.1 SLA_CHECK_SECONDS=2 npm start`.)

Not covered yet: business hours and time zones (the clock runs at night too),
and a named manager for escalations (they go to the alert channel).

## Dashboard

Open <http://localhost:3000/dashboard> while the router runs. It reads the same
files the router writes (`data/events.jsonl`, `data/assignments.json`,
`data/dead-letter.jsonl`), so there is nothing extra to set up. Filter by 7
days, 30 days or all time; it refreshes every 30 seconds.

| Shows | Worked out from |
|---|---|
| Leads, and how many went to nobody | one event per processed lead |
| Form to Slack alert, median and 90th percentile | time from the webhook arriving to the alert being sent |
| Enrichment complete, and hit rate per provider | every provider call the waterfall made |
| Enrichment cost per lead | the prices in `config/enrichment.json`, which are placeholders until you enter your contract rates |
| Worked within 15 minutes, per rep | the response-time records: worked in time, missed and passed on, or still running |
| Leads per day by tier, leads by owner, recent leads | the same events |

Every chart has a table view. The metrics are also at `GET /api/metrics?days=7`
(`30`, or `all`). Company names, tiers and reps only: no personal names or
emails. The page has no login of its own, so in production put it behind your
SSO or VPN.

To try it with data, without touching `data/`, use the `dashboard-demo`
entry in `.claude/launch.json`. It runs on port 3995 with its own `data-demo/`
folder and a 3-second response limit.

## Run it

Needs Node 24 or newer. There are no dependencies to install.

```
npm test          # 74 tests: normalization, signatures, enrichment, scoring, routing, SLA, metrics, HubSpot requests, end to end over HTTP
npm start         # http://localhost:3000 serves the Ratecairn demo form
npm run send      # in a second terminal: sends every fixture lead, signed
npm run claim -- fx-001   # a rep takes a lead, which stops its 15-minute clock
npm run reset     # wipes data/ to start over
```

With no configuration it runs fully local: the CRM is a JSON file
(`data/crm.json`, seeded from `fixtures/crm-seed.json`) and Slack messages are
written to `data/outbox.jsonl`.

To use a real HubSpot account and Slack channel, follow
[`docs/setup.md`](docs/setup.md). It takes about 15 minutes, and
`npm run connect` checks the keys before anything runs.

The HubSpot adapter uses the date-versioned API (`/crm/objects/2026-09/...`)
with a service key. Its requests are pinned by tests against HubSpot's docs,
but it **has not yet been run against a real account**.

## Layout

```
client/ratecairn.md      the fictional client: company, ICP, personas, team
config/icp.json          scoring rules: points, disqualifiers, tiers
config/enrichment.json   provider order, timeouts, cache lifetimes, prices
config/team.json         reps, pools, who is out of office
config/routing.json      tier and region to pool, response-time SLA
src/app.ts               HTTP routes, 202-then-process, in-flight tracking
src/pipeline.ts          match, enrich, score, route, write, alert, log
src/score.ts             the scorer: points with reasons, disqualifiers, tier
src/route.ts             who gets a lead, round robin
src/sla.ts               15-minute check: reassign or escalate
src/metrics.ts           dashboard numbers from the event log
src/enrich/              waterfall, cache, providers, address guard
src/normalize.ts         validation, email and domain cleanup
src/signature.ts         HMAC signing and verification
src/crm/                 HubSpot adapter and the local JSON stand-in
src/notify/slack.ts      Block Kit alert, webhook or local outbox
fixtures/                seed CRM and test leads, one per edge case
public/index.html        the client's demo request page
public/dashboard.html    the dashboard
```
