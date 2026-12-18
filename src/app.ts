// HTTP layer. Two entry points:
//   POST /webhook/inbound    signed webhook from a form provider (the real integration point)
//   POST /site/demo-request  stands in for the marketing site's backend: it stamps and signs the
//                            browser's form and hands it to the same webhook handler
// The webhook answers 202 straight away and processes in the background, so a slow CRM
// never makes the form provider time out and retry.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { normalize, validate } from './normalize.ts';
import { SIGNATURE_HEADER, TIMESTAMP_HEADER, sign, verify } from './signature.ts';
import { createPipeline, type PipelineDeps } from './pipeline.ts';

const MAX_BODY = 64 * 1024;

export type AppDeps = PipelineDeps & { webhookSecret: string; publicDir: string; quiet?: boolean };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

export function createApp(deps: AppDeps) {
  const processLead = createPipeline(deps);
  const inFlight = new Set<Promise<unknown>>();
  const log = (...a: unknown[]) => deps.quiet || console.log(...a);

  /** Shared by the webhook route and the simulated site backend. */
  function ingest(rawBody: string, signature: string | undefined, timestamp: string | undefined) {
    const check = verify(deps.webhookSecret, signature, timestamp, rawBody);
    if (!check.ok) return { status: 401, body: { error: check.reason } };

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { status: 400, body: { error: 'body is not JSON' } };
    }
    const v = validate(parsed);
    if (!v.ok) return { status: 422, body: { error: 'invalid submission', details: v.errors } };

    const lead = normalize(v.value);
    if (!deps.store.claim(lead.submissionId)) {
      return { status: 200, body: { status: 'duplicate', submission_id: lead.submissionId } };
    }

    const receivedAt = Date.now();
    const job = processLead(lead, receivedAt)
      .then((e) => log(`[routed] ${lead.submissionId} → ${e.owner} in ${e.received_to_alert_ms}ms`))
      .catch((err: Error) => {
        console.error(`[failed] ${lead.submissionId}: ${err.message}`);
        deps.store.deadLetter({ at: new Date().toISOString(), submission_id: lead.submissionId, error: err.message, raw: v.value });
      })
      .finally(() => inFlight.delete(job));
    inFlight.add(job);
    return { status: 202, body: { status: 'accepted', submission_id: lead.submissionId } };
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, crm: deps.crm.name, notifier: deps.notifier.name });

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(`${deps.publicDir}/index.html`));
      }

      if (req.method === 'POST' && url.pathname === '/webhook/inbound') {
        const body = await readBody(req);
        const r = ingest(body, req.headers[SIGNATURE_HEADER] as string, req.headers[TIMESTAMP_HEADER] as string);
        return json(res, r.status, r.body);
      }

      if (req.method === 'POST' && url.pathname === '/site/demo-request') {
        let form: Record<string, unknown>;
        try {
          form = JSON.parse(await readBody(req));
        } catch {
          return json(res, 400, { error: 'body is not JSON' });
        }
        const body = JSON.stringify({ ...form, submission_id: randomUUID(), submitted_at: new Date().toISOString() });
        const ts = String(Math.floor(Date.now() / 1000));
        const r = ingest(body, sign(deps.webhookSecret, ts, body), ts);
        return json(res, r.status, r.body);
      }

      json(res, 404, { error: 'not found' });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 500;
      json(res, status, { error: status === 500 ? 'internal error' : (err as Error).message });
      if (status === 500) console.error(err);
    }
  });

  return {
    server,
    /** Waits for every lead accepted so far to finish processing (used by tests and shutdown). */
    drain: async () => {
      while (inFlight.size) await Promise.allSettled([...inFlight]);
    },
  };
}
