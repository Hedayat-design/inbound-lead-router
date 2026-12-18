# Client brief: Ratecairn (fictional)

> **Ratecairn is invented for this project.** The company, its people, its
> customers and every number below are made up so the engine has a realistic
> client to serve. Any resemblance to a real company is accidental. Domains use
> the reserved `.example` suffix so nothing here resolves to a real site.

## The company

Ratecairn sells **usage-based billing and pricing software to B2B SaaS
companies**. It meters product usage, turns it into invoices, and lets finance
and RevOps teams change pricing without an engineering sprint.

- Stage: Series B, about 140 employees
- Sales motion: inbound-led. Demo requests and trial signups from the website
  are the main pipeline source; outbound tops it up
- Price point: mid five figures ACV, so every qualified demo request matters
- Regions sold into: North America, UK and Europe, India
- Main alternatives buyers compare: Chargebee, Stripe Billing, Metronome, Orb,
  and "our own billing code"

## Why inbound routing matters to them

The website gets demo requests at all hours across three regions. Today a
marketing ops person checks a form inbox and assigns leads by hand, so a good
lead can wait hours. Students, agencies and competitors fill in the same form
and eat rep time. The engine exists to fix both.

## Ideal customer profile

### Firmographics

| Field | Fit | Why |
|---|---|---|
| Business model | B2B SaaS, API or developer platform, data infrastructure | Usage to bill |
| Employees | 50 to 1,000 (sweet spot 100 to 500) | Has a finance team, no procurement committee |
| Region | North America, UK and Europe, India | Where the reps are |
| Funding | Series A to D, or profitable | Budget for tooling |

### Technographic signals

- Stripe or a legacy billing tool in the stack (they are replacing or extending it)
- Segment, Snowflake or BigQuery (usage data already flows somewhere)
- Salesforce or HubSpot as CRM (quote-to-cash integration matters)

### Buying triggers

- Moving from seat-based to usage-based or hybrid pricing
- Launching an AI feature priced per call or per token
- Finance team rebuilding invoicing after a billing error

### Disqualifiers

- Agencies and consultancies (they resell, they don't buy)
- B2C, e-commerce and marketplaces (different billing problem)
- Under 20 employees or pre-revenue (no budget yet)
- Over 5,000 employees (procurement outlasts the sales cycle; goes to the
  enterprise team, not inbound)
- Students, job seekers, and competitors researching pricing

## Buyer personas

| Persona | Typical titles | Weight |
|---|---|---|
| RevOps leader | Head of RevOps, VP Revenue Operations, Director of Business Systems | Primary |
| Finance leader | CFO, VP Finance, Head of Billing, Controller | Primary |
| Pricing / product | Head of Pricing, Head of Monetization, VP Product | Secondary |
| Engineering | Head of Engineering, Staff Engineer on billing | Influencer |
| Founder | CEO, Co-founder (under 200 employees) | Primary when small |

## Sales team (fictional)

| Rep | Role | Covers |
|---|---|---|
| Mara Lindqvist | Account Executive | UK and Europe |
| Jonah Pierce | Account Executive | North America |
| Dana Okafor | Account Executive | North America |
| Aarav Mehta | Account Executive | India |
| Leo Brandt | SDR | All regions, Tier B and unassigned |
| Sofia Ruiz | Customer Success | Existing customers |

Machine-readable versions live in `config/icp.json` and `config/team.json`.
