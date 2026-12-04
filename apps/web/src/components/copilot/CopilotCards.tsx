import { Link } from "react-router-dom";
import { AlertTriangle, FileCode2, Layers, ServerCrash, ShieldAlert, Bug, ExternalLink, History } from "lucide-react";
import type { CopilotCard } from "../../context/CopilotContext";

// Renders Copilot's structured evidence. Every link is an internal TestMind app path returned by
// the server; anything that is not a same-origin path is shown as text, never as a link.
export function isInternalPath(href: unknown): href is string {
  return typeof href === "string" && href.startsWith("/") && !href.startsWith("//") && !href.includes("\\");
}

function AppLink({ to, children }: { to: unknown; children: React.ReactNode }) {
  if (!isInternalPath(to)) return <span>{children}</span>;
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200 underline underline-offset-2">
      {children}
      <ExternalLink className="h-3 w-3 opacity-70" />
    </Link>
  );
}

const STATUS_TONE: Record<string, string> = {
  succeeded: "text-emerald-300 bg-emerald-500/10 border-emerald-400/20",
  passed: "text-emerald-300 bg-emerald-500/10 border-emerald-400/20",
  failed: "text-rose-300 bg-rose-500/10 border-rose-400/20",
  partial: "text-amber-300 bg-amber-500/10 border-amber-400/20",
  unverified: "text-amber-300 bg-amber-500/10 border-amber-400/20",
  blocked: "text-amber-300 bg-amber-500/10 border-amber-400/20",
  running: "text-sky-300 bg-sky-500/10 border-sky-400/20",
};

function Pill({ value }: { value: string | null | undefined }) {
  const v = String(value ?? "unknown");
  return <span className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${STATUS_TONE[v] ?? "text-slate-300 bg-white/5 border-white/10"}`}>{v}</span>;
}

function Shell({ icon: Icon, title, children, tone = "violet" }: { icon: React.ElementType; title: React.ReactNode; children: React.ReactNode; tone?: "violet" | "rose" | "amber" }) {
  const border = tone === "rose" ? "border-rose-400/25" : tone === "amber" ? "border-amber-400/25" : "border-violet-400/20";
  return (
    <div className={`rounded-2xl border ${border} bg-white/[0.03] px-3.5 py-3 text-xs text-slate-300`}>
      <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold text-white">
        <Icon className="h-3.5 w-3.5 text-violet-300" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </div>
      {children}
    </div>
  );
}

function JobSummary({ d }: { d: any }) {
  return (
    <Shell icon={Layers} title={<>Job <span className="font-mono">{d.id}</span></>}>
      <div className="flex flex-wrap items-center gap-2">
        <Pill value={d.status} />
        <span className="text-slate-400">{d.kind}</span>
        {d.project?.name && <span className="text-slate-400">· {d.project.name}</span>}
      </div>
      {d.objective && <p className="mt-1.5 text-slate-300 line-clamp-2">{d.objective}</p>}
      {d.error && <p className="mt-1.5 text-rose-300/90 line-clamp-3">{d.error}</p>}
      {Array.isArray(d.stages) && d.stages.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {d.stages.map((s: any) => (
            <span key={s.stage} title={s.reason ?? ""} className="rounded-md bg-white/5 px-1.5 py-0.5 text-[10px]">
              {s.stage}: <span className={s.outcome === "succeeded" ? "text-emerald-300" : s.outcome === "failed" ? "text-rose-300" : "text-amber-200"}>{s.outcome ?? "-"}</span>
            </span>
          ))}
        </div>
      )}
      {d.coverage && <p className="mt-2 text-slate-400">Coverage: {d.coverage.counts?.passed ?? 0}/{d.coverage.total} scenarios passed{d.coverage.counts?.failed ? `, ${d.coverage.counts.failed} failed` : ""}{d.coverage.counts?.blocked ? `, ${d.coverage.counts.blocked} blocked` : ""}</p>}
      {Array.isArray(d.testRuns) && d.testRuns.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {d.testRuns.slice(0, 5).map((r: any) => (
            <li key={r.id} className="flex items-center gap-2">
              <AppLink to={r.link}><span className="font-mono">{r.id.slice(0, 10)}…</span></AppLink>
              <Pill value={r.status} />
              {r.counts && <span className="text-slate-400">{r.counts.passed} passed / {r.counts.failed} failed</span>}
            </li>
          ))}
        </ul>
      )}
      {d.links?.job && <div className="mt-2"><AppLink to={d.links.job}>Open job page</AppLink></div>}
    </Shell>
  );
}

function GeneratedTests({ d }: { d: any }) {
  return (
    <Shell icon={FileCode2} title={`${d.specCount} generated spec file${d.specCount === 1 ? "" : "s"}`}>
      {d.generatedDir && <p className="mb-2 break-all font-mono text-[10px] text-slate-400">{d.generatedDir}</p>}
      {d.note && <p className="text-amber-200/90">{d.note}</p>}
      <ul className="space-y-2">
        {(d.specs ?? []).slice(0, 20).map((s: any) => (
          <li key={s.storagePath}>
            <div className="flex items-center gap-2">
              <AppLink to={s.suiteLink}><span className="font-mono break-all">{s.file}</span></AppLink>
              {!s.existsOnDisk && <span className="text-[10px] text-rose-300">missing on disk</span>}
            </div>
            {Array.isArray(s.testTitles) && s.testTitles.length > 0 && (
              <ul className="mt-0.5 list-disc pl-4 text-slate-400">
                {s.testTitles.slice(0, 6).map((t: string, i: number) => <li key={i} className="truncate">{t}</li>)}
                {s.testTitles.length > 6 && <li className="list-none text-slate-500">+{s.testTitles.length - 6} more</li>}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {Array.isArray(d.notGenerated) && d.notGenerated.length > 0 && <p className="mt-2 text-slate-400">{d.notGenerated.length} planned scenario(s) were not generated.</p>}
    </Shell>
  );
}

const CATEGORY_ICON: Record<string, React.ElementType> = { infrastructure: ServerCrash, navigation: ServerCrash, auth: ShieldAlert };

function FailureGroups({ d }: { d: any }) {
  const t = d.totals ?? {};
  return (
    <Shell icon={Bug} tone={t.failed ? "rose" : "violet"} title={`${t.failed ?? 0} failed result${t.failed === 1 ? "" : "s"} · ${d.groups?.length ?? 0} group${d.groups?.length === 1 ? "" : "s"}`}>
      {t.infrastructureFailures > 0 && <p className="mb-2 text-amber-200">{t.infrastructureFailures} failure(s) are infrastructure/environment errors - fix those before judging assertions.</p>}
      {(d.runLevelErrors ?? []).slice(0, 2).map((e: any) => (
        <p key={e.runId} className="mb-1 text-rose-300/90 line-clamp-2">Run <AppLink to={e.link}><span className="font-mono">{e.runId.slice(0, 10)}…</span></AppLink> ({e.category}): {e.message}</p>
      ))}
      <ul className="space-y-2.5">
        {(d.groups ?? []).map((g: any, i: number) => {
          const Icon = CATEGORY_ICON[g.category] ?? AlertTriangle;
          return (
            <li key={i} className="rounded-xl bg-white/[0.03] p-2">
              <div className="flex items-center gap-1.5 font-semibold text-white">
                <Icon className={`h-3.5 w-3.5 ${g.infrastructure ? "text-amber-300" : "text-rose-300"}`} />
                {g.category}{g.infrastructure ? " (infrastructure)" : ""} × {g.count}
              </div>
              <p className="mt-0.5 font-mono text-[10px] text-slate-400 break-all">{g.signature}</p>
              <p className="mt-1">{g.likelyRootCause}</p>
              <p className="mt-1 text-violet-200">Next: {g.recommendedNextStep}</p>
              <ul className="mt-1 list-disc pl-4 text-slate-400">
                {(g.tests ?? []).slice(0, 5).map((x: any, j: number) => (
                  <li key={j}><AppLink to={x.link}>{x.title}</AppLink>{x.laterPassed ? <span className="text-emerald-300"> · passed on re-run</span> : null}</li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </Shell>
  );
}

function RecentJobs({ d }: { d: any }) {
  return (
    <Shell icon={History} title="Recent jobs">
      <ul className="space-y-1">
        {(d.jobs ?? []).map((j: any) => (
          <li key={j.id} className="flex items-center gap-2">
            <AppLink to={j.link}><span className="font-mono">{j.id.slice(0, 10)}…</span></AppLink>
            <Pill value={j.status} />
            <span className="truncate text-slate-400">{j.objective ?? j.kind}</span>
          </li>
        ))}
      </ul>
    </Shell>
  );
}

export function CopilotCards({ cards }: { cards: CopilotCard[] }) {
  if (!cards?.length) return null;
  return (
    <div className="mb-2 space-y-2">
      {cards.map((c, i) => {
        if (c.type === "notice") {
          return (
            <Shell key={i} icon={AlertTriangle} tone={c.level === "error" ? "rose" : "amber"} title={c.title}>
              <p>{c.message}</p>
            </Shell>
          );
        }
        if (c.type === "job_summary") return <JobSummary key={i} d={c.data} />;
        if (c.type === "generated_tests") return <GeneratedTests key={i} d={c.data} />;
        if (c.type === "failure_groups") return <FailureGroups key={i} d={c.data} />;
        if (c.type === "recent_jobs") return <RecentJobs key={i} d={c.data} />;
        return null; // run_results are summarized in the job card / answer text
      })}
    </div>
  );
}
