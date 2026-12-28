import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Input } from '@/components/ui/input';

/**
 * The list scrolls with the page or the group policy drawer. `--list-top` is where its sticky
 * toolbar stops: below the app top bar on the page, or at the top of the drawer body.
 */
export const accessListCardClassNames = {
  organization: 'bg-background [--list-top:--spacing(14)]',
  group: 'bg-surface-raised [--list-top:0px]',
};

/**
 * `--list-sticky` is the bottom of the sticky toolbar, which is 15 spacing units tall. The scroll
 * margins of the row controls keep keyboard focus clear of the sticky header above, and of the
 * unsaved changes bar or drawer footer below.
 */
export const accessListClassName =
  'relative [--list-sticky:calc(var(--list-top)+--spacing(15))] scroll-mt-(--list-sticky) [overflow-anchor:none] [&_tbody_:focus-visible]:scroll-mt-[calc(var(--list-sticky)+--spacing(12))] [&_tbody_:focus-visible]:scroll-mb-40';
export const accessListHeaderClassName =
  'bg-card sticky top-(--list-sticky) z-10 border-b-0 shadow-[inset_0_-1px_0_var(--border)] [&_th]:h-9 [&_tr]:h-9 [&_tr]:border-b-0';

/** Returns to the first row when the filters change while the list is scrolled. */
export function useListTopOnFilterChange(
  listRef: RefObject<HTMLElement | null>,
  filterKey: string
) {
  const previousKey = useRef(filterKey);
  useLayoutEffect(() => {
    if (previousKey.current === filterKey) return;
    previousKey.current = filterKey;
    const list = listRef.current;
    const header = list?.querySelector('thead');
    if (!list || !header) return;
    // The sticky header leaves the top of the list only once the list has scrolled under it.
    if (header.getBoundingClientRect().top > list.getBoundingClientRect().top + 1) {
      list.scrollIntoView({ block: 'start', behavior: 'instant' });
    }
  }, [filterKey, listRef]);
}

/** Stays visible while the list scrolls. In narrow containers only the search field fits. */
export function AccessListToolbar({
  search,
  onSearchChange,
  label,
  children,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="bg-inherit @max-2xl:contents @2xl:sticky @2xl:top-(--list-top) @2xl:z-10 @2xl:flex @2xl:items-center @2xl:gap-3 @2xl:px-4 @2xl:py-3">
      <div className="sticky top-(--list-top) z-10 bg-inherit px-4 py-3 @2xl:static @2xl:flex-1 @2xl:p-0">
        <Input
          value={search}
          onChange={event => onSearchChange(event.target.value)}
          placeholder={`${label}…`}
          aria-label={label}
          className="h-9"
        />
      </div>
      <div className="flex flex-wrap items-center gap-3 px-4 @2xl:p-0">{children}</div>
    </div>
  );
}
