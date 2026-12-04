// Accepts any backend status string: unknown values render neutrally instead of unstyled,
// and snake_case statuses (needs_review, awaiting_approval) render as readable labels.
const TONES: Record<string, string> = {
  queued:            "bg-slate-100 text-slate-700",
  running:           "bg-blue-100 text-blue-800",
  succeeded:         "bg-emerald-100 text-emerald-800",
  failed:            "bg-rose-100 text-rose-800",
  skipped:           "bg-slate-100 text-slate-500",
  canceled:          "bg-slate-200 text-slate-700",
  cancelled:         "bg-slate-200 text-slate-700",
  paused:            "bg-violet-100 text-violet-700",
  awaiting_approval: "bg-violet-100 text-violet-700",
  needs_review:      "bg-amber-100 text-amber-800",
  blocked:           "bg-orange-100 text-orange-800",
  partial:           "bg-amber-100 text-amber-800",
  unverified:        "bg-amber-100 text-amber-800",
};

export default function StatusBadge({ status }: { status: string | null | undefined }) {
  const value = status ?? "unknown";
  return (
    <span className={`inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ${TONES[value] ?? "bg-slate-100 text-slate-600"}`}>
      {value.replace(/_/g, " ")}
    </span>
  );
}
