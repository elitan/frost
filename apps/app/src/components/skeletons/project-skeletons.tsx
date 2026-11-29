import { SkeletonBlock, SkeletonStatus } from "./skeleton-block";

const NAME_WIDTHS = ["w-32", "w-24", "w-36", "w-28", "w-40", "w-20"];
const META_WIDTHS = ["w-44", "w-36", "w-48", "w-40", "w-32", "w-44"];

/** Mirrors the layout of `ProjectCard` (header, service chips, footer). */
export function ProjectCardSkeleton({ index = 0 }: { index?: number }) {
  return (
    <div className="flex flex-col rounded-xl border border-neutral-800/90 bg-neutral-900/90">
      <div className="flex items-center justify-between gap-3 px-4 pt-4">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <SkeletonBlock className="h-10 w-10 shrink-0 rounded-lg" />
          <div className="min-w-0 flex-1 space-y-2">
            <SkeletonBlock
              className={`h-4 ${NAME_WIDTHS[index % NAME_WIDTHS.length]}`}
            />
            <SkeletonBlock
              className={`h-3 ${META_WIDTHS[index % META_WIDTHS.length]}`}
            />
          </div>
        </div>
        <SkeletonBlock className="h-5 w-16 shrink-0 rounded-full" />
      </div>
      <div className="flex items-center gap-1.5 px-4 py-3.5">
        <SkeletonBlock className="h-6 w-20 rounded-md" />
        <SkeletonBlock className="h-6 w-24 rounded-md" />
      </div>
      <div className="flex items-center justify-between rounded-b-xl border-t border-neutral-800/70 bg-neutral-950/35 px-4 py-2.5">
        <SkeletonBlock className="h-3 w-24" />
        <SkeletonBlock className="h-3 w-3 rounded" />
      </div>
    </div>
  );
}

export function ProjectGridSkeleton({ count = 6 }: { count?: number }) {
  return (
    <SkeletonStatus
      label="Loading projects"
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3"
    >
      {Array.from({ length: count }, function renderCard(_, index) {
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder list
        return <ProjectCardSkeleton key={index} index={index} />;
      })}
    </SkeletonStatus>
  );
}

/** Mirrors `ProjectListRow` on the home page. */
export function ProjectRowSkeleton({ index = 0 }: { index?: number }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border border-neutral-800 bg-neutral-900 px-4 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <SkeletonBlock className="h-8 w-8 shrink-0 rounded-md" />
        <div className="space-y-2">
          <SkeletonBlock
            className={`h-4 ${NAME_WIDTHS[index % NAME_WIDTHS.length]}`}
          />
          <SkeletonBlock
            className={`h-3 ${META_WIDTHS[index % META_WIDTHS.length]}`}
          />
        </div>
      </div>
      <div className="hidden items-center gap-2 md:flex">
        <SkeletonBlock className="h-4 w-16" />
        <SkeletonBlock className="h-5 w-16 rounded-full" />
      </div>
    </div>
  );
}

export function ProjectListSkeleton({ count = 4 }: { count?: number }) {
  return (
    <SkeletonStatus label="Loading projects" className="space-y-2">
      {Array.from({ length: count }, function renderRow(_, index) {
        // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder list
        return <ProjectRowSkeleton key={index} index={index} />;
      })}
    </SkeletonStatus>
  );
}
