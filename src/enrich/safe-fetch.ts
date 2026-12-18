// Fetches a company's home page without letting a lead point the server at itself.
// The domain comes from a public form, so someone could submit "localhost" or a name that
// resolves to 169.254.169.254 (cloud metadata). Every address is checked at connect time,
// after DNS, which also covers redirects and DNS rebinding.
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

export class BlockedAddressError extends Error {}

/** True for loopback, private, link-local, CGNAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff') || v.startsWith('64:ff9b:') || v.startsWith('2001:db8');
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

const guardedLookup: typeof lookup = ((hostname: string, options: any, callback: any) => {
  lookup(hostname, { ...options, all: true }, (err, addresses: any) => {
    if (err) return callback(err);
    const list = addresses as Array<{ address: string; family: number }>;
    const bad = list.find((a) => isPrivateAddress(a.address));
    if (bad) return callback(new BlockedAddressError(`${hostname} resolves to a non-public address (${bad.address})`));
    if (options?.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}) as typeof lookup;

export type Page = { url: string; status: number; html: string };

export type SafeFetchOptions = { signal?: AbortSignal; maxBytes?: number; maxRedirects?: number };

export async function fetchPage(url: string, opts: SafeFetchOptions = {}): Promise<Page> {
  const maxBytes = opts.maxBytes ?? 1_000_000;
  let current = new URL(url);
  for (let hop = 0; hop <= (opts.maxRedirects ?? 3); hop++) {
    if (current.protocol !== 'https:' && current.protocol !== 'http:') throw new BlockedAddressError(`refusing ${current.protocol} URL`);
    if (current.port && current.port !== '80' && current.port !== '443') throw new BlockedAddressError(`refusing port ${current.port}`);
    if (isIP(current.hostname.replace(/^\[|\]$/g, '')) && isPrivateAddress(current.hostname.replace(/^\[|\]$/g, ''))) {
      throw new BlockedAddressError(`refusing non-public address ${current.hostname}`);
    }
    const res = await request(current, opts.signal);
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current);
      continue;
    }
    const type = String(res.headers['content-type'] ?? '');
    if (type && !type.includes('html')) {
      res.resume();
      return { url: current.href, status: res.statusCode ?? 0, html: '' };
    }
    return { url: current.href, status: res.statusCode ?? 0, html: await readBody(res, maxBytes) };
  }
  throw new Error('too many redirects');
}

function request(url: URL, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.get(
      url,
      {
        lookup: guardedLookup,
        signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; inbound-router/0.1; company enrichment)',
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Encoding': 'gzip, deflate, br',
        },
      },
      resolve,
    );
    req.on('error', reject);
  });
}

function readBody(res: http.IncomingMessage, maxBytes: number): Promise<string> {
  const enc = String(res.headers['content-encoding'] ?? '');
  const stream =
    enc === 'gzip' ? res.pipe(createGunzip()) : enc === 'deflate' ? res.pipe(createInflate()) : enc === 'br' ? res.pipe(createBrotliDecompress()) : res;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBytes) {
        // Enough to read the head of the page; stop downloading.
        chunks.push(c);
        res.destroy();
        resolve(Buffer.concat(chunks).toString('utf8'));
        return;
      }
      chunks.push(c);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}
