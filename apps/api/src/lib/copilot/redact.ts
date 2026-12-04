// Copilot redaction: every value a Copilot tool returns passes through here before it reaches
// the model or the browser. Reuses the workflow redactor (sensitive keys, Bearer/key=value
// shapes, exact project-secret values) and adds common credential token shapes that appear in
// logs and stack traces.
import { redactWorkflowValue } from "@testmind/core/workflow";

const TOKEN_SHAPES: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style keys
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWTs
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, // Stripe / Clerk
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
// user:password@ in any URL (database URLs, basic-auth URLs).
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
const COOKIE_HEADER = /\b(set-cookie|cookie)\s*:\s*[^\n]+/gi;

export function redactText(text: string, secrets: string[] = []): string {
  let out = redactWorkflowValue(text, secrets);
  for (const re of TOKEN_SHAPES) out = out.replace(re, "[redacted]");
  out = out.replace(URL_CREDENTIALS, "$1[redacted]@");
  out = out.replace(COOKIE_HEADER, "$1: [redacted]");
  return out;
}

/** Deep redaction of a JSON-able value (sensitive keys are fully withheld). */
export function redactForCopilot<T>(value: T, secrets: string[] = []): T {
  const keyed = redactWorkflowValue(value, secrets);
  const visit = (node: unknown): unknown => {
    if (typeof node === "string") return redactText(node, secrets);
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v)]));
    return node;
  };
  return visit(keyed) as T;
}
