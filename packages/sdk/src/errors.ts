// Structured errors. The API key is never included in any message or property.

export class TestMindError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly retryable: boolean;
  constructor(message: string, opts: { status?: number; code?: string; requestId?: string | null; retryable?: boolean } = {}) {
    super(message);
    this.name = new.target.name;
    this.status = opts.status ?? 0;
    this.code = opts.code ?? "error";
    this.requestId = opts.requestId ?? null;
    this.retryable = opts.retryable ?? false;
  }
}
/** 401: missing, invalid, revoked or expired API key. */
export class AuthenticationError extends TestMindError {}
/** 403 insufficient_scope: the service principal lacks a scope. */
export class PermissionError extends TestMindError {}
/** 403 entitlement/feature/license: the organization's license does not allow this now. */
export class EntitlementError extends TestMindError {}
/** 404: missing OR not visible to this principal (the API does not distinguish). */
export class NotFoundError extends TestMindError {}
/** 400/422: invalid request (including Idempotency-Key reuse with a different body). */
export class ValidationError extends TestMindError {}
/** 409: invalid state, or an identical request is still in progress. */
export class ConflictError extends TestMindError {}
/** 429. */
export class RateLimitError extends TestMindError {
  readonly retryAfterSeconds: number;
  constructor(message: string, opts: ConstructorParameters<typeof TestMindError>[1] & { retryAfterSeconds?: number }) {
    super(message, { ...opts, retryable: true });
    this.retryAfterSeconds = opts.retryAfterSeconds ?? 1;
  }
}
/** 5xx. */
export class ServerError extends TestMindError {}
/** Transport failure (DNS, connection, TLS, aborted). */
export class NetworkError extends TestMindError {}
/** A client-side wait (e.g. waitForCompletion) exceeded its deadline. */
export class TimeoutError extends TestMindError {}

export function errorFromResponse(status: number, body: any, headers: { get(name: string): string | null }): TestMindError {
  const e = body && typeof body === "object" && body.error && typeof body.error === "object" ? body.error : {};
  const code = typeof e.code === "string" ? e.code : `http_${status}`;
  const message = typeof e.message === "string" ? e.message : `HTTP ${status}`;
  const requestId = typeof e.requestId === "string" ? e.requestId : headers.get("x-request-id");
  const o = { status, code, requestId };
  if (status === 401) return new AuthenticationError(message, o);
  if (status === 403) return code === "insufficient_scope" ? new PermissionError(message, o) : new EntitlementError(message, o);
  if (status === 404) return new NotFoundError(message, o);
  if (status === 409) return new ConflictError(message, { ...o, retryable: code === "idempotency_in_progress" });
  if (status === 429) return new RateLimitError(message, { ...o, retryAfterSeconds: Number(headers.get("retry-after")) || 1 });
  if (status === 400 || status === 422) return new ValidationError(message, o);
  if (status >= 500) return new ServerError(message, { ...o, retryable: true });
  return new TestMindError(message, o);
}
