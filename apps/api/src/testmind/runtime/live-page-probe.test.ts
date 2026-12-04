import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { probeSelectorCandidates, looksAuthGated } from "./live-page-probe.js";

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>
) {
  const server: Server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

test("looksAuthGated matches auth-shaped paths and full URLs", () => {
  assert.equal(looksAuthGated("/login"), true);
  assert.equal(looksAuthGated("/account/login"), true);
  assert.equal(looksAuthGated("https://example.com/sso/callback"), true);
  assert.equal(looksAuthGated("/forgot-password"), false);
  assert.equal(looksAuthGated("https://example.com/dashboard"), false);
});

test("probeSelectorCandidates resolves a real candidate against a live fixture page", async () => {
  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body>
        <input name="forgot-email-input" placeholder="Email" />
        <button type="submit">Send reset link</button>
      </body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        baseUrl,
        [
          {
            key: "fields.forgot-email-input",
            kind: "fill",
            candidates: ["#does-not-exist", "[name=\"forgot-email-input\"]", "input"],
            identity: { tokens: ["forgot-email-input"] },
          },
          {
            key: "buttons.submit",
            kind: "click",
            candidates: ["button[type=\"submit\"]"],
            identity: { tokens: [], originalSelector: "button[type=\"submit\"]" },
          },
        ],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000, perCandidateTimeoutMs: 500, totalBudgetMs: 8000 }
      );

      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.equal(outcome.results.length, 2);
      const field = outcome.results.find((r) => r.key === "fields.forgot-email-input");
      assert.equal(field?.selectedSelector, '[name="forgot-email-input"]');
      assert.equal(field?.matchCount, 1);
      // the non-matching candidate was tried first and recorded, even though it failed
      assert.deepEqual(field?.attemptedSelectors, ["#does-not-exist", '[name="forgot-email-input"]']);

      const button = outcome.results.find((r) => r.key === "buttons.submit");
      assert.equal(button?.selectedSelector, 'button[type="submit"]');
      assert.equal(button?.matchCount, 1);
    }
  );
});

test("probeSelectorCandidates treats a non-unique candidate as unresolved and records why", async () => {
  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body>
        <button>One</button>
        <button>Two</button>
        <button>Three</button>
      </body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        baseUrl,
        [{ key: "buttons.generic", kind: "click", candidates: ["button"] }],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000, perCandidateTimeoutMs: 500, totalBudgetMs: 8000 }
      );
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.equal(outcome.results[0].selectedSelector, null);
      assert.equal(outcome.results[0].matchCount, null);
      assert.deepEqual(outcome.results[0].rejected, [{ selector: "button", reason: "ambiguous: 3 matches" }]);
    }
  );
});

const PROBE_OPTS = { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000, perCandidateTimeoutMs: 400, totalBudgetMs: 10000 };

test("probe (local fixture): six matching buttons are rejected, a semantically wrong unique element is rejected, the intended control is accepted", async () => {
  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body>
        <header>${Array.from({ length: 6 }, (_, i) => `<button class="nav-btn" data-testid="nav-${i}">Nav ${i}</button>`).join("")}</header>
        <div id="reset-email" data-testid="reset-email">Enter your email below</div>
        <input type="email" data-testid="reset-email-input" aria-label="Email address">
        <button type="button" data-testid="reset-submit-btn" disabled>Disabled twin</button>
        <button type="button" data-testid="reset-send-btn">Send reset code</button>
      </body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(baseUrl, [
        // Six identical candidates: never "pick the first one".
        { key: "buttons.nav", kind: "click", candidates: [".nav-btn"], identity: { tokens: ["nav-btn"] } },
        // Unique but wrong: a <div> is not a fillable field; the real input comes next and is accepted.
        { key: "fields.reset-email", kind: "fill", candidates: ["#reset-email", '[data-testid="reset-email-input"]'], identity: { tokens: ["reset-email"] } },
        // Unique but disabled, then unique and enabled with the step's identity.
        { key: "buttons.reset-send", kind: "click", candidates: ['[data-testid="reset-submit-btn"]', '[data-testid="reset-send-btn"]'], identity: { tokens: ["reset-send-btn"] } },
        // Unique, clickable, but not the control the step meant.
        { key: "buttons.checkout", kind: "click", candidates: ['[data-testid="reset-send-btn"]'], identity: { tokens: ["checkout-submit"] } },
      ], PROBE_OPTS);
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      const by = (k: string) => outcome.results.find((r) => r.key === k)!;
      assert.equal(by("buttons.nav").selectedSelector, null);
      assert.match(by("buttons.nav").rejected![0].reason, /ambiguous: 6 matches/);
      assert.equal(by("fields.reset-email").selectedSelector, '[data-testid="reset-email-input"]');
      assert.match(by("fields.reset-email").rejected![0].reason, /not an editable text field/);
      assert.deepEqual(by("fields.reset-email").semantic, { verified: true, identity: "data-testid", role: "textbox" });
      assert.equal(by("fields.reset-email").element?.editable, true);
      assert.equal(by("buttons.reset-send").selectedSelector, '[data-testid="reset-send-btn"]');
      assert.match(by("buttons.reset-send").rejected![0].reason, /disabled/);
      assert.equal(by("buttons.reset-send").element?.accessibleName, "Send reset code");
      assert.equal(by("buttons.checkout").selectedSelector, null);
      assert.match(by("buttons.checkout").rejected![0].reason, /identity does not match/);
    }
  );
});

test("probeSelectorCandidates leaves a target unresolved when no candidate matches", async () => {
  await withServer(
    (_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body><p>Nothing here</p></body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        baseUrl,
        [{ key: "fields.missing", kind: "fill", candidates: ["#nope", "[name=\"nope\"]"] }],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000, perCandidateTimeoutMs: 300, totalBudgetMs: 8000 }
      );
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.equal(outcome.results[0].selectedSelector, null);
      assert.equal(outcome.results[0].matchCount, null);
      assert.deepEqual(outcome.results[0].attemptedSelectors, ["#nope", '[name="nope"]']);
    }
  );
});

test("probeSelectorCandidates fails closed (authGated) when the target path looks auth-gated, before navigating", async () => {
  let hit = false;
  await withServer(
    (_req, res) => {
      hit = true;
      res.end("should never be reached");
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        `${baseUrl}/login`,
        [{ key: "fields.x", kind: "fill", candidates: ["input"] }],
        { allowPrivateHosts: true, allowHttp: true }
      );
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.authGated, true);
    }
  );
  assert.equal(hit, false, "server should never have received a request for an auth-gated path");
});

test("probeSelectorCandidates fails closed (authGated) on a post-navigation redirect to a login-shaped path", async () => {
  await withServer(
    (req, res) => {
      if (req.url === "/dashboard") {
        res.statusCode = 302;
        res.setHeader("Location", "/login");
        res.end();
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body><p>Please sign in</p></body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        `${baseUrl}/dashboard`,
        [{ key: "fields.x", kind: "fill", candidates: ["input"] }],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000 }
      );
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.authGated, true);
    }
  );
});

test("probeSelectorCandidates rejects loopback/private destinations by default (SSRF guard), before launching a browser", async () => {
  const outcome = await probeSelectorCandidates(
    "http://127.0.0.1:1/whatever",
    [{ key: "fields.x", kind: "fill", candidates: ["input"] }]
    // no allowPrivateHosts override -> production default applies
  );
  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.authGated, false);
  assert.match(outcome.reason, /Destination rejected/);
});

test("probeSelectorCandidates degrades to ok:false, never throws, on navigation timeout", async () => {
  await withServer(
    (_req, res) => {
      // Never respond -> triggers a navigation timeout.
      void _req;
      void res;
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        baseUrl,
        [{ key: "fields.x", kind: "fill", candidates: ["input"] }],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 500, totalBudgetMs: 3000 }
      );
      assert.equal(outcome.ok, false);
      if (outcome.ok) return;
      assert.equal(outcome.authGated, false);
      assert.match(outcome.reason, /Navigation failed/);
    }
  );
});

test("probeSelectorCandidates is observational only: a real click-tracking button is never actually clicked", async () => {
  let clicked = false;
  await withServer(
    (req, res) => {
      if (req.url === "/clicked") {
        clicked = true;
        res.end("ok");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end(`<!doctype html><html><body>
        <button id="danger" onclick="fetch('/clicked')">Delete everything</button>
      </body></html>`);
    },
    async (baseUrl) => {
      const outcome = await probeSelectorCandidates(
        baseUrl,
        [{ key: "buttons.danger", kind: "click", candidates: ["#danger"], identity: { tokens: ["danger"] } }],
        { allowPrivateHosts: true, allowHttp: true, navigationTimeoutMs: 5000, perCandidateTimeoutMs: 500, totalBudgetMs: 8000 }
      );
      assert.equal(outcome.ok, true);
      if (!outcome.ok) return;
      assert.equal(outcome.results[0].selectedSelector, "#danger");
    }
  );
  assert.equal(clicked, false, "probing must never trigger the button's click handler");
});
