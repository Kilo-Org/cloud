'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import type { KFactoryTaskProgress } from '@/lib/kfactory/tasks';
import { cn } from '@/lib/utils';
import { TaskProgressBadge, TaskProgressRange } from './viewer-progress';

export type TaskTreeLinkItem = {
  id: string;
  title: string;
  href: string;
  active: boolean;
  defaultOpen: boolean;
  progress: KFactoryTaskProgress;
  milestones: {
    id: string;
    title: string;
    href: string;
    active: boolean;
    progress: KFactoryTaskProgress;
  }[];
};

const taskLink =
  'flex min-h-11 min-w-0 flex-1 items-center rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-surface-selected aria-[current=page]:text-foreground md:min-h-9';

const milestoneLink =
  'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[current=page]:bg-surface-selected aria-[current=page]:text-foreground md:min-h-9';

const milestoneBadge =
  'inline-flex h-5 shrink-0 items-center rounded-md border border-border bg-surface-raised px-1.5 font-mono text-[10px] font-semibold tracking-wide text-muted-foreground';

export function TaskTreeLinks({ items }: { items: TaskTreeLinkItem[] }) {
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});

  return (
    <ul className="max-h-56 space-y-1 overflow-y-auto py-2 md:max-h-none md:overflow-visible">
      {items.map(item => {
        const open = Object.hasOwn(overrides, item.id) ? overrides[item.id] : item.defaultOpen;
        const hasMilestones = item.milestones.length > 0;
        const listId = `milestones-${item.id}`;
        return (
          <li key={item.id} className="space-y-0.5">
            <div className="flex min-w-0 items-center gap-0.5">
              {hasMilestones ? (
                <button
                  type="button"
                  className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7"
                  aria-expanded={open}
                  aria-controls={listId}
                  aria-label={`${open ? 'Collapse' : 'Expand'} milestones for ${item.title}`}
                  onClick={() => setOverrides(current => ({ ...current, [item.id]: !open }))}
                >
                  <ChevronRight
                    size={16}
                    aria-hidden
                    className={cn('transition-transform', open && 'rotate-90')}
                  />
                </button>
              ) : (
                <span className="size-8 shrink-0 md:size-7" aria-hidden />
              )}
              <Link
                prefetch={false}
                className={taskLink}
                href={item.href}
                aria-current={item.active ? 'page' : undefined}
              >
                <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                <TaskProgressRange progress={item.progress} className="ml-auto" />
              </Link>
            </div>
            {hasMilestones ? (
              <ul id={listId} hidden={!open} className="ml-4 space-y-0.5 border-l pl-2">
                {item.milestones.map(milestone => (
                  <li key={milestone.id}>
                    <Link
                      prefetch={false}
                      className={milestoneLink}
                      href={milestone.href}
                      aria-current={milestone.active ? 'page' : undefined}
                    >
                      <span className={milestoneBadge}>{milestone.id}</span>
                      <span className="min-w-0 flex-1 truncate">{milestone.title}</span>
                      <TaskProgressBadge progress={milestone.progress} className="ml-auto" />
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
