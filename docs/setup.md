# Connecting HubSpot and Slack

About 15 minutes. Both are free. Keys go in `.env`, which git ignores, so they
never get committed. Don't paste them into a chat.

## 1. Slack: an incoming webhook

1. If you don't have a workspace to test in, create a free one at
   [slack.com/get-started](https://slack.com/get-started). Make a channel
   called `#inbound-leads`.
2. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App**
   → **From scratch**. Name it `Ratecairn Router` and pick your workspace.
3. In the left menu, open **Incoming Webhooks** and switch it **On**.
4. Click **Add New Webhook**, choose `#inbound-leads`, and allow it.
5. Copy the URL that starts with `https://hooks.slack.com/services/`.

## 2. HubSpot: a service key

HubSpot stopped letting accounts create "private apps" in October 2026.
**Service keys** replace them for this kind of integration.

1. Sign up for a free HubSpot account at
   [hubspot.com](https://www.hubspot.com/products/get-started). A developer
   test account also works. Use a fresh account, not one with real customers.
2. In HubSpot, open **Development** → **Keys** → **Service keys**. Some
   accounts show it under **Settings** → **Integrations** → **Service keys**
   instead.
3. Click **Create service key** and name it `inbound-router`.
4. Click **Add new scope** and tick these six:
   - `crm.objects.contacts.read`
   - `crm.objects.contacts.write`
   - `crm.objects.companies.read`
   - `crm.objects.companies.write`
   - `crm.objects.owners.read`
   - `crm.schemas.contacts.write` (lets the router add its score fields)
5. Click **Create**, open the key, click **Show**, then **Copy**.

You need to be a Super Admin in the account. Whoever creates the account is
one.

## 3. Put both in `.env`

Copy the example file:

```powershell
Copy-Item .env.example .env
```

Open `.env` and fill in:

```
WEBHOOK_SECRET=any-long-random-string
CRM_MODE=hubspot
HUBSPOT_TOKEN=paste the service key
HUBSPOT_PORTAL_ID=          # npm run connect tells you this
SLACK_WEBHOOK_URL=paste the webhook URL
```

## 4. Check the connection

```powershell
npm run connect
```

You should see a test message arrive in `#inbound-leads`. The command also
prints your HubSpot account id (put it in `HUBSPOT_PORTAL_ID`) and the
account's owners.

**Owners (optional).** A HubSpot owner has to be a real user in the account,
so the six fictional reps can't be owners. For the demo you can put your own
owner id against one or more reps in `config/team.json` → `hubspot_owner_id`.
Without that, leads still route and Slack still names the rep; the owner field
in HubSpot just stays empty.

Then create the three score fields on contacts (Inbound score, Inbound tier,
Inbound score reasons) and Ratecairn's existing accounts (one customer, one
open opportunity, one prospect with a contact). This also proves the key can
write. Run it before the first real lead, or HubSpot will refuse the score
fields:

```powershell
npm run connect -- --seed
```

## 5. Run it for real

```powershell
npm run reset
```
```powershell
npm start
```

In a second terminal:

```powershell
npm run send
```

Each lead should appear in HubSpot (Contacts and Companies) and as a message in
`#inbound-leads` with an **Open in CRM** button. You can also fill in the form
at http://localhost:3000.

If a lead fails, the server prints why and saves it to
`data/dead-letter.jsonl`. A 403 means a scope is missing from the service key.
