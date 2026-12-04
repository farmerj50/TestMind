import type { FastifyInstance } from "fastify";
import { getAuth } from "@clerk/fastify";
import { ensureClient } from "../agent/openai.js";
import { openAiCopilotLlm, runCopilotTurn, type CopilotLlm } from "../lib/copilot/service.js";
import type { CopilotFocus } from "../lib/copilot/intent.js";

// Root cause of the old navigation-only behaviour: this route used to be a bare LLM stream
// with a static feature-tour prompt and no access to any TestMind data, so the model could
// only describe where things are. It now resolves job/run IDs against the user's authorized
// projects and answers from read-only tool results (lib/copilot/*).

function llmOrNull(): CopilotLlm | null {
  try {
    return openAiCopilotLlm(ensureClient(), process.env.AGENT_MODEL || "gpt-4o-mini");
  } catch {
    return null; // no OPENAI_API_KEY: Copilot still returns the retrieved evidence
  }
}

function asFocus(raw: unknown): CopilotFocus | null {
  const f = raw as any;
  if (!f || typeof f !== "object" || typeof f.id !== "string" || !/^c[a-z0-9]{24}$/.test(f.id)) return null;
  if (f.kind !== "operator_job" && f.kind !== "test_run") return null;
  // Focus is only a hint: every tool re-authorizes the ID server-side.
  return { kind: f.kind, id: f.id, projectId: typeof f.projectId === "string" ? f.projectId.slice(0, 40) : null };
}

export default async function copilotRoutes(app: FastifyInstance) {
  app.post("/copilot/chat", async (req, reply) => {
    const { userId } = getAuth(req);
    if (!userId) return reply.code(401).send({ error: "Unauthorized" });

    const body = (req.body ?? {}) as { messages?: unknown; context?: { route?: unknown; projectId?: unknown; focus?: unknown } };
    const context = {
      route: typeof body.context?.route === "string" ? body.context.route : undefined,
      projectId: typeof body.context?.projectId === "string" ? body.context.projectId : undefined,
      focus: asFocus(body.context?.focus),
    };

    // CORS headers must be set manually on reply.raw — the @fastify/cors plugin
    // injects via onSend which never fires when reply.raw is used directly.
    const reqOrigin = req.headers.origin as string | undefined;
    if (reqOrigin) {
      reply.raw.setHeader("Access-Control-Allow-Origin", reqOrigin);
      reply.raw.setHeader("Access-Control-Allow-Credentials", "true");
      reply.raw.setHeader("Vary", "Origin");
    }
    reply.raw.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    reply.raw.setHeader("Cache-Control", "no-cache, no-transform");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.setHeader("X-Accel-Buffering", "no");
    reply.raw.flushHeaders();

    try {
      await runCopilotTurn({
        userId,
        messages: body.messages,
        context,
        llm: llmOrNull(),
        emit: (event) => reply.raw.write(`data: ${JSON.stringify(event)}\n\n`),
      });
      reply.raw.write("data: [DONE]\n\n");
    } catch (err: any) {
      reply.raw.write(`data: ${JSON.stringify({ error: String(err?.message ?? "Copilot error").slice(0, 300) })}\n\n`);
    } finally {
      reply.raw.end();
    }
  });
}
