'use client';

import { Settings } from 'lucide-react';
import Link from 'next/link';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ViewerTimestamp } from './viewer-ui';

export type DocumentMenuRevision = {
  id: string;
  version: number;
  href: string;
  createdAt: string;
  isCurrent: boolean;
  isSelected: boolean;
};

export function DocumentMenu({ revisions }: { revisions: DocumentMenuRevision[] }) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Document actions"
          className="text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-ring inline-flex size-7 shrink-0 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none"
        >
          <Settings size={15} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-muted-foreground text-xs">Version history</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {revisions.map(revision => (
          <DropdownMenuItem key={revision.id} asChild>
            <Link
              prefetch={false}
              href={revision.href}
              aria-label={`Inspect document version ${revision.version}`}
              className="flex w-full flex-col items-start gap-0.5"
            >
              <span className="flex items-center gap-2">
                <span className={revision.isSelected ? 'font-medium text-foreground' : undefined}>
                  v{revision.version}
                </span>
                {revision.isCurrent ? (
                  <span className="text-muted-foreground text-[10px] tracking-wide uppercase">
                    Current
                  </span>
                ) : null}
                {revision.isSelected ? (
                  <span className="text-muted-foreground text-[10px] tracking-wide uppercase">
                    Selected
                  </span>
                ) : null}
              </span>
              <ViewerTimestamp value={revision.createdAt} />
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
