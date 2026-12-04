import { ProxyAgent, request } from 'undici';
import { checkTestTarget } from '../lib/outbound-policy.js';
import { startEgressProxy } from '../lib/egress-proxy.js';

/** Reuse the existing checked, DNS-pinned transport; never fall back to a direct request. */
export async function standaloneApiRequest(url: string, options: {
  method: string; headers: Record<string, string>; body?: string; timeoutMs: number;
  environment?: { baseUrl: string } | null;
}) {
  const target = (await checkTestTarget(url)).url;
  if (options.environment && target.origin !== new URL(options.environment.baseUrl).origin) {
    throw new Error('Target is outside the selected environment origin');
  }
  const proxy = await startEgressProxy();
  const dispatcher = new ProxyAgent(proxy.url);
  try {
    const response = await request(target, {
      method: options.method, headers: options.headers, body: options.body,
      dispatcher, signal: AbortSignal.timeout(options.timeoutMs),
      // Bare undici.request does not follow redirects. Keep this dispatcher free
      // of redirect interceptors so 3xx remains inspectable without forwarding credentials.
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2_000_000) throw new Error('Response exceeds API test body limit');
      chunks.push(Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return { statusCode: response.statusCode, headers: response.headers, body: { text: async () => text } };
  } finally {
    // Destroy, rather than wait for keep-alive/unfinished response streams on errors.
    try { await dispatcher.destroy(); } finally { await proxy.close(); }
  }
}
