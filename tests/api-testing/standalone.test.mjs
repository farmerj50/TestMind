// Phase 1 acceptance: production executor + transport, local HTTP fixtures, in-memory DB.
// No application .env, production credentials, queue jobs or persistent database writes.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { loadTs } from '../workflows/operator-harness.mjs';
import * as core from '../../packages/testmind-core/workflow/index.js';
import { standaloneApiRequest } from '../../apps/api/src/runner/api-test-http.ts';
import { checkTestTarget } from '../../apps/api/src/lib/outbound-policy.ts';
import { startEgressProxy } from '../../apps/api/src/lib/egress-proxy.ts';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const savedEnv = Object.fromEntries(['NODE_ENV', 'TM_OUTBOUND_DEV_FIXTURES', 'TM_ALLOW_PRIVATE_OUTBOUND'].map(k => [k, process.env[k]]));
const credential = 'synthetic-bearer-canary-123';
const cookie = 'synthetic-cookie-canary-456';
const variable = 'synthetic-variable-canary-789';
let server, forbidden, origin, forbiddenOrigin, forbiddenConnections = 0;
const received = [];
before(async () => {
  forbidden = http.createServer((_req, res) => res.end('must never be reached'));
  forbidden.on('connection', () => forbiddenConnections++);
  await new Promise(resolve => forbidden.listen(0, '127.0.0.1', resolve));
  forbiddenOrigin = `http://127.0.0.1:${forbidden.address().port}`;
  server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fixture');
    received.push({ method: req.method, path: url.pathname, query: url.searchParams.get('value'), auth: req.headers.authorization, body });
    if (url.pathname === '/redirect') {
      res.writeHead(Number(url.searchParams.get('status')), { location: forbiddenOrigin + '/private' }).end(); return;
    }
    if (url.pathname === '/slow') { res.writeHead(200); res.write('start'); return; }
    if (url.pathname === '/large') { res.end('x'.repeat(2_000_001)); return; }
    if (url.pathname === '/text') {
      res.end('x'.repeat(1995) + credential + ' ' + cookie + ' ' + variable); return;
    }
    res.setHeader('content-type', 'application/json');
    res.setHeader('set-cookie', `sid=${cookie}; HttpOnly`);
    res.setHeader('x-echo', credential);
    res.end(JSON.stringify({ method: req.method, value: url.searchParams.get('value'), body,
      echo: req.headers.authorization?.replace(/^Bearer /, '') ?? null,
      cookieEcho: cookie, variableEcho: variable, password: 'synthetic-response-password' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  process.env.NODE_ENV = 'development';
  process.env.TM_OUTBOUND_DEV_FIXTURES = origin;
  delete process.env.TM_ALLOW_PRIVATE_OUTBOUND;
});
after(async () => {
  server.closeAllConnections(); forbidden.closeAllConnections();
  await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => forbidden.close(resolve))]);
  for (const [key, value] of Object.entries(savedEnv)) value === undefined ? delete process.env[key] : process.env[key] = value;
});

function harness({ baseUrl = origin, environment = null, cases = [{}], transport = standaloneApiRequest, session = null, workflow = false } = {}) {
  const rows = [], updates = [];
  let sessionReads = 0, watched = 0, stopped = 0, claims = 0;
  const db = {
    apiTestRun: {
      findUnique: async () => ({ id: 'run', collectionId: 'collection', status: 'queued' }),
      update: async ({ data }) => { updates.push(data); return data; },
    },
    apiCollection: { findUnique: async () => ({ id: 'collection', projectId: 'project', baseUrl, environment }) },
    apiTestCase: { findMany: async () => cases.map((c, i) => ({ id: `case-${i}`, method: 'GET', path: '/echo', expectedStatus: 200, ...c })) },
    apiTestResult: { create: async ({ data }) => { rows.push(data); return data; } },
    securityAuthSession: { findUnique: async () => { sessionReads++; return session; } },
  };
  const service = loadTs('apps/api/src/runner/api-test-service.ts', {
    '../prisma.js': { prisma: db }, '@testmind/core/workflow': core,
    './api-test-http.js': { standaloneApiRequest: transport },
    '../lib/workflow-http.js': { workflowHttpRequest: async (_url, options) => ({ status: 200, headers: {}, body: { echo: options.headers.Authorization } }) },
    '../lib/workflow-execution-policy.js': {
      authorizedWorkflowContext: async () => ({ environment: null }),
      claimWorkflowChildRun: async () => { claims++; return true; },
      watchWorkflowExecution: () => { watched++; return { signal: new AbortController().signal, stop: () => stopped++ }; },
    },
  });
  return { rows, updates, get sessionReads() { return sessionReads; }, get lifecycle() { return { claims, watched, stopped }; },
    run: () => service.runApiTests({ runId: 'run', projectId: 'project', collectionId: 'collection', ...(workflow ? { workflowRunId: 'workflow' } : {}) }) };
}

for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
  test(`approved fixture preserves ${method}, query, headers, body and actual-value assertions`, async () => {
    const h = harness({ environment: { projectId: 'project', baseUrl: origin, variables: { value: variable } }, cases: [{
      method, headers: { Authorization: `Bearer ${credential}`, Cookie: `sid=${cookie}`, 'Content-Type': 'application/json' },
      queryParams: { value: '{{value}}' }, ...(method === 'GET' ? {} : { bodyJson: '{"value":"{{value}}"}' }),
      assertions: [{ type: 'json_path_equals', path: '$.method', value: method },
        { type: 'json_path_equals', path: '$.echo', value: credential },
        { type: 'json_path_equals', path: '$.variableEcho', value: variable },
        { type: 'header_exists', name: 'set-cookie' }],
    }] });
    await h.run();
    assert.equal(h.rows[0].status, 'passed');
    assert.equal(h.rows[0].statusCode, 200);
    assert.equal(received.at(-1).method, method);
    assert.equal(received.at(-1).query, variable);
    assert.equal(received.at(-1).auth, `Bearer ${credential}`);
    if (method !== 'GET') assert.equal(JSON.parse(received.at(-1).body).value, variable);
    for (const secret of [credential, cookie, variable, 'synthetic-response-password']) assert.ok(!JSON.stringify(h.rows).includes(secret));
    assert.equal(h.updates.at(-1).summary.passed, 1);
    assert.equal(h.updates.at(-1).status, 'completed');
  });
}

for (const destination of ['https://127.0.0.1:1', 'https://[::1]:1', 'https://10.0.0.1', 'https://169.254.169.254', 'https://[::ffff:127.0.0.1]:1', 'file:///tmp/secret', 'https://user:secret@example.test']) {
  test(`prohibited destination is an infrastructure error without an outbound connection: ${destination}`, async () => {
    const h = harness({ baseUrl: destination }); await h.run();
    assert.equal(h.rows[0].status, 'error'); assert.equal(h.rows[0].statusCode, null);
    assert.equal(h.updates.at(-1).summary.errors, 1); assert.equal(h.updates.at(-1).summary.failed, 0);
    assert.equal(forbiddenConnections, 0);
  });
}

test('unapproved loopback fixture is refused; approved fixture exceptions are disabled in production', async () => {
  const h = harness({ baseUrl: forbiddenOrigin }); await h.run(); assert.equal(h.rows[0].status, 'error');
  process.env.NODE_ENV = 'production';
  try { const production = harness(); await production.run(); assert.equal(production.rows[0].status, 'error'); }
  finally { process.env.NODE_ENV = 'development'; }
  assert.equal(forbiddenConnections, 0);
});

for (const status of [301, 302, 303, 307, 308]) {
  test(`${status} redirects remain inspectable and never forward requests or credentials`, async () => {
    const h = harness({ cases: [{ path: `/redirect?status=${status}`, expectedStatus: status, headers: { Authorization: `Bearer ${credential}` } }] });
    await h.run(); assert.equal(h.rows[0].status, 'passed'); assert.equal(h.rows[0].statusCode, status);
    assert.equal(forbiddenConnections, 0);
  });
}

test('DNS rebinding is denied at the proxy connection boundary', async () => {
  let admissionLookups = 0, connectionLookups = 0;
  const rebound = loadTs('apps/api/src/runner/api-test-http.ts', {
    undici: require('undici'),
    '../lib/outbound-policy.js': { checkTestTarget: url => checkTestTarget(url, { resolveHost: async () => { admissionLookups++; return ['93.184.216.34']; } }) },
    '../lib/egress-proxy.js': { startEgressProxy: () => startEgressProxy({ resolveHost: async () => { connectionLookups++; return ['127.0.0.1']; } }) },
  });
  const h = harness({ baseUrl: `https://rebind.example.test:${forbidden.address().port}`, transport: rebound.standaloneApiRequest });
  await h.run(); assert.equal(h.rows[0].status, 'error');
  assert.equal(admissionLookups, 1); assert.ok(connectionLookups >= 1); assert.equal(forbiddenConnections, 0);
});

for (const [name, session] of [
  ['missing', null], ['unauthenticated', { projectId: 'project', status: 'pending' }],
  ['expired', { projectId: 'project', status: 'expired' }],
  ['missing material', { projectId: 'project', status: 'authenticated', storagePath: null }],
  ['unsupported material', { projectId: 'project', status: 'authenticated', storagePath: '/synthetic/never-read' }],
  ['cross-project', { projectId: 'foreign', status: 'authenticated', storagePath: '/synthetic/foreign' }],
]) {
  test(`auth session ${name} fails closed before session lookup or HTTP`, async () => {
    const before = received.length;
    const h = harness({ session, cases: [{ authSessionId: `session-${name}` }] }); await h.run();
    assert.equal(h.rows[0].status, 'error'); assert.match(h.rows[0].error, /cannot inject/);
    assert.equal(h.sessionReads, 0); assert.equal(received.length, before);
  });
}

test('foreign collection environments are rejected before reading secrets or executing requests', async () => {
  const h = harness({ environment: { projectId: 'foreign', baseUrl: origin, variables: { password: variable } } });
  const count = received.length; await assert.rejects(h.run(), /environment is outside/);
  assert.equal(received.length, count); assert.equal(h.rows.length, 0);
});

test('selected environment origin remains enforced', async () => {
  const h = harness({ environment: { projectId: 'project', baseUrl: forbiddenOrigin, variables: {} } });
  const count = received.length; await h.run(); assert.equal(h.rows[0].status, 'error');
  assert.match(h.rows[0].error, /selected environment origin/); assert.equal(received.length, count);
});

test('text previews redact before truncating a credential at the boundary', async () => {
  const h = harness({ environment: { projectId: 'project', baseUrl: origin, variables: { value: variable } }, cases: [{ path: '/text', headers: { Authorization: `Bearer ${credential}`, Cookie: `sid=${cookie}` } }] });
  await h.run(); assert.equal(h.rows[0].status, 'passed');
  assert.equal(h.rows[0].bodyPreview, 'x'.repeat(1995) + '[reda');
});

test('literal JSON/query credentials and errors are sanitized before persistence', async () => {
  const values = ['synthetic-body-secret', 'synthetic-query-secret', variable, credential, cookie];
  const h = harness({ environment: { projectId: 'project', baseUrl: origin, variables: { custom: variable } }, cases: [{
    headers: { Authorization: `Bearer ${credential}`, Cookie: `sid=${cookie}` },
    bodyJson: JSON.stringify({ password: values[0] }), queryParams: { api_key: values[1] },
  }], transport: async () => { throw new Error(values.join(' / ')); } });
  await h.run(); assert.equal(h.rows[0].status, 'error');
  for (const value of values) assert.ok(!JSON.stringify(h.rows).includes(value));
});

test('failed assertions retain their verdict but not secret expected/actual values', async () => {
  const h = harness({ cases: [{ headers: { Authorization: `Bearer ${credential}` }, assertions: [
    { type: 'json_path_equals', path: '$.echo', value: 'different' },
    { type: 'json_path_equals', path: '$.method', value: credential },
  ] }] });
  await h.run(); assert.equal(h.rows[0].status, 'failed'); assert.equal(h.updates.at(-1).summary.failed, 1);
  assert.ok(!JSON.stringify(h.rows).includes(credential));
});

test('body timeout and size limits produce errors, never fabricated empty-body passes', async () => {
  for (const path of ['/slow', '/large']) {
    const h = harness({ cases: [{ path, timeoutMs: path === '/slow' ? 100 : 3000 }] });
    await h.run(); assert.equal(h.rows[0].status, 'error'); assert.equal(h.rows[0].bodyPreview, null);
  }
});

test('workflow path retains its transport, child claim and cancellation watcher', async () => {
  const h = harness({ workflow: true, cases: [{ headers: { Authorization: `Bearer ${credential}` }, assertions: [{ type: 'json_path_equals', path: '$.echo', value: `Bearer ${credential}` }] }],
    transport: async () => { throw new Error('standalone transport must not run'); } });
  await h.run(); assert.equal(h.rows[0].status, 'passed');
  assert.deepEqual(h.lifecycle, { claims: 1, watched: 1, stopped: 1 });
  assert.ok(!JSON.stringify(h.rows).includes(credential));
});
