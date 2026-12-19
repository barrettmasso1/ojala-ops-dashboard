import React, { type ReactNode } from "react";
import { VISIBLE_CUP_SIZES, type VisibleCupSize } from "@/lib/visibleCupReadingsPresentation";

export function CupMetricCard({
  id, title, total, counts, totalId, detail, includeUnknown = false, children,
}: {
  id?: string;
  title: string;
  total: number | null;
  counts: Partial<Record<VisibleCupSize, number | null>> | null;
  totalId: string;
  detail: ReactNode;
  includeUnknown?: boolean;
  children?: ReactNode;
}) {
  const sizes = includeUnknown ? VISIBLE_CUP_SIZES : VISIBLE_CUP_SIZES.slice(0, 4);
  return (
    <article id={id} aria-label={title} className="min-w-0 scroll-mt-20 rounded-xl border border-[#d8e2da] bg-white px-3 py-2 text-[#24332f]">
      <div className="flex min-h-10 items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p data-testid={totalId} aria-label={`Total · ${title}`} className="shrink-0 font-serif text-3xl leading-none tabular-nums">
          {total ?? "—"}
        </p>
      </div>
      <div className="h-5 truncate text-xs leading-5 text-[#52665f]">{detail}</div>
      <dl aria-label={`Desglose · ${title}`} className={`mt-1.5 grid gap-1.5 border-t border-[#edf1ed] pt-1.5 text-xs tabular-nums ${includeUnknown ? "grid-cols-5" : "grid-cols-4"}`}>
        {sizes.map(size => (
          <div key={size.key} className="min-w-0">
            <dt className="line-clamp-2 h-7 leading-[14px] text-[#52665f]">{size.label}</dt>
            <dd className="h-5 font-medium">{counts?.[size.key] ?? "—"}</dd>
          </div>
        ))}
      </dl>
      {children}
    </article>
  );
}
