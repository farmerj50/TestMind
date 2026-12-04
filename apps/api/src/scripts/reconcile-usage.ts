// Usage reconciliation (outbox recovery, settlement, orphan report, counter recompute).
//   tsx src/scripts/reconcile-usage.ts [--org <orgId>] [--dry-publish]
// --dry-publish: never publish to BullMQ (reports what would be republished as pending).
import { prisma } from "../prisma.js";
import { reconcileUsage } from "../lib/licensing/reconcile.js";

const i = process.argv.indexOf("--org");
const orgId = i > -1 ? process.argv[i + 1] : undefined;
const dry = process.argv.includes("--dry-publish");
try {
  const publisher = dry ? null : (await import("../runner/queue.js")).queuePublisher;
  const report = await reconcileUsage({ publisher, orgId });
  console.log(JSON.stringify(report, null, 2));
} catch (err: any) {
  console.error(`reconcile-usage: ${err?.message ?? err}`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
  process.exit();
}
