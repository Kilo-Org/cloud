import { useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** Height of the app top bar (56px) plus the sticky toolbar (60px); matches `top-29`. */
const STICKY_OFFSET = 116;

/** Returns the page to the first row when the filters change while the list is scrolled. */
export function useListTopOnFilterChange(
  listRef: RefObject<HTMLElement | null>,
  filterKey: string,
  enabled: boolean
) {
  const previousKey = useRef(filterKey);
  useLayoutEffect(() => {
    if (previousKey.current === filterKey) return;
    previousKey.current = filterKey;
    if (!enabled || !listRef.current) return;
    const top = listRef.current.getBoundingClientRect().top;
    if (top < STICKY_OFFSET) window.scrollBy({ top: top - STICKY_OFFSET, behavior: 'instant' });
  }, [enabled, filterKey, listRef]);
}

export function AccessListToolbar({
  search,
  onSearchChange,
  label,
  sticky,
  children,
}: {
  search: string;
  onSearchChange: (value: string) => void;
  label: string;
  /** Keep the toolbar visible while the page scrolls. Below `xl` only the search field fits. */
  sticky: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        sticky
          ? 'bg-background max-xl:contents xl:sticky xl:top-14 xl:z-10 xl:flex xl:items-center xl:gap-3 xl:px-4 xl:py-3'
          : 'flex flex-wrap items-center gap-3 px-4 pt-3'
      )}
    >
      <div
        className={cn(
          sticky
            ? 'bg-background sticky top-14 z-10 px-4 py-3 xl:static xl:flex-1 xl:p-0'
            : 'min-w-40 flex-1'
        )}
      >
        <Input
          value={search}
          onChange={event => onSearchChange(event.target.value)}
          placeholder={`${label}…`}
          aria-label={label}
          className="h-9"
        />
      </div>
      <div className={cn(sticky ? 'flex flex-wrap items-center gap-3 px-4 xl:p-0' : 'contents')}>
        {children}
      </div>
    </div>
  );
}
