// Retries a call to an outside API on rate limits, server errors and network failures.

export class HttpError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string, label: string) {
    super(`${label} failed with HTTP ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

const retryable = (err: unknown) =>
  !(err instanceof HttpError) || err.status === 429 || err.status >= 500;

export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 400): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!retryable(err) || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i + Math.random() * 100));
    }
  }
  throw lastErr;
}

/** fetch that throws HttpError on a non-2xx answer and returns parsed JSON (or null for 204). */
export async function fetchJson(url: string, init: RequestInit, label: string): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, text, label);
  return text ? JSON.parse(text) : null;
}
