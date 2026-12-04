import { Worker } from "bullmq";
import { prisma } from "../prisma.js";
import { scheduleQueue, enqueueOperatorJob, registerScheduleTrigger, type ScheduleTriggerPayload } from "./queue.js";
import { redis } from "./redis.js";

/**
 * Opt-in periodic usage reconciliation (outbox recovery, settlement, orphan report, counters).
 * Off unless TM_USAGE_RECONCILE_INTERVAL_MS is set (>= 60000) and licensing is not "off".
 */
function startUsageReconciliation() {
  const every = Number(process.env.TM_USAGE_RECONCILE_INTERVAL_MS ?? 0);
  if (!Number.isFinite(every) || every < 60_000 || (process.env.TM_LICENSING_MODE ?? "observe") === "off") return;
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const [{ reconcileUsage }, { queuePublisher }] = await Promise.all([import("../lib/licensing/reconcile.js"), import("./queue.js")]);
      const r = await reconcileUsage({ publisher: queuePublisher });
      if (r.republished.length || r.abandoned.length || r.orphans.length) console.log(`[usage] reconciled: ${r.republished.length} republished, ${r.abandoned.length} abandoned, ${r.orphans.length} orphan(s) reported`);
    } catch (err) {
      console.warn("[usage] reconciliation failed", err);
    } finally {
      running = false;
    }
  }, every).unref();
}

/** Opt-in webhook dispatch (emit execution events + deliver due webhooks). Off unless TM_WEBHOOK_DISPATCH_INTERVAL_MS >= 5000. */
function startWebhookDispatch() {
  const every = Number(process.env.TM_WEBHOOK_DISPATCH_INTERVAL_MS ?? 0);
  if (!Number.isFinite(every) || every < 5_000) return;
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const { emitExecutionEvents, deliverDue } = await import("../lib/webhooks/service.js");
      await emitExecutionEvents();
      await deliverDue();
    } catch (err) {
      console.warn("[webhooks] dispatch failed", err);
    } finally {
      running = false;
    }
  }, every).unref();
}

export async function startScheduler(): Promise<void> {
  startUsageReconciliation();
  startWebhookDispatch();
  const schedules = await prisma.operatorSchedule.findMany({ where: { enabled: true } });

  for (const s of schedules) {
    await registerScheduleTrigger({ scheduleId: s.id, projectId: s.projectId }, { pattern: s.cron, tz: s.timezone ?? undefined });
  }

  if (schedules.length) {
    console.log(`[scheduler] registered ${schedules.length} schedule(s)`);
  }

  // Worker that fires when a repeatable schedule job runs
  const worker = new Worker<ScheduleTriggerPayload>(
    "schedule-trigger",
    async (job) => {
      const { scheduleId, projectId } = job.data;

      const schedule = await prisma.operatorSchedule.findUnique({ where: { id: scheduleId } });
      if (!schedule || !schedule.enabled) return;

      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { ownerId: true } });
      if (!project) return;

      const context = (schedule.contextJson ?? {}) as Record<string, any>;
      const devAgentTemplate = context.devAgentTemplate as
        | { mode?: string; instructionText?: string; budgetUsd?: number; maxIterations?: number; testCommand?: string; targetRepo?: string }
        | undefined;

      if (devAgentTemplate) {
        // Each firing creates a FRESH DevAgentRun from the template, rather than ever
        // reusing/mutating a prior run - same one-schedule-many-runs shape as every other
        // scheduled job in this file.
        const { buildInstructionText } = await import("../lib/dev-agent-self-improvement.js");
        const mode = (devAgentTemplate.mode as "assigned" | "selfImprovement" | "both") ?? "selfImprovement";
        const instructionText = await buildInstructionText(mode, projectId, devAgentTemplate.instructionText ?? null);

        const run = await prisma.devAgentRun.create({
          data: {
            projectId,
            mode,
            targetRepo: devAgentTemplate.targetRepo ?? "testmind",
            instructionText,
            budgetUsd: devAgentTemplate.budgetUsd,
            maxIterations: devAgentTemplate.maxIterations ?? undefined,
            testCommand: devAgentTemplate.testCommand,
            timezone: schedule.timezone,
            requestedBy: project.ownerId,
          },
        });
        const opJob = await prisma.operatorJob.create({
          data: {
            projectId,
            type: "autonomousDev",
            objective: `Scheduled Autonomous Dev Mode (${schedule.cron})`,
            requestedBy: project.ownerId,
            contextJson: { triggeredBy: "schedule", scheduleId, devAgentRunId: run.id },
          },
        });
        await prisma.devAgentRun.update({ where: { id: run.id }, data: { operatorJobId: opJob.id } });

        await prisma.operatorSchedule.update({ where: { id: scheduleId }, data: { lastRunAt: new Date() } });
        await enqueueOperatorJob(opJob.id, { kind: "root", actor: { type: "system", id: `schedule:${scheduleId}` }, origin: "schedule" }, { durable: true });
        return;
      }

      const opJob = await prisma.operatorJob.create({
        data: {
          projectId,
          type: "qa",
          objective: `Scheduled run (${schedule.cron})`,
          requestedBy: project.ownerId,
          contextJson: {
            triggeredBy: "schedule",
            scheduleId,
            autonomous: true,
            ...context,
          },
        },
      });

      await prisma.operatorSchedule.update({
        where: { id: scheduleId },
        data: { lastRunAt: new Date() },
      });

      await enqueueOperatorJob(opJob.id, { kind: "root", actor: { type: "system", id: `schedule:${scheduleId}` }, origin: "schedule" });
    },
    { connection: redis }
  );

  worker.on("failed", (job, err) => {
    console.error(`[scheduler] job ${job?.id} failed:`, err);
  });
}

/** Register or update the repeatable entry for a single schedule. */
export async function registerScheduleJob(scheduleId: string, projectId: string, cron: string, timezone?: string): Promise<void> {
  await registerScheduleTrigger({ scheduleId, projectId }, { pattern: cron, tz: timezone ?? undefined });
}

/** Remove the repeatable entry for a single schedule. */
export async function removeScheduleJob(scheduleId: string, cron: string): Promise<void> {
  try {
    await scheduleQueue.removeRepeatable("scheduled-trigger", { pattern: cron }, `sched-${scheduleId}`);
  } catch {
    // ignore if not registered
  }
}
