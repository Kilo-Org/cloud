'use client';

import { CalendarClock } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';

import { Banner } from '@/components/shared/Banner';
import { useTRPC } from '@/lib/trpc/utils';

function formatLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const dateStr = date.toLocaleString();
  const timeZoneName = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' })
    .formatToParts(date)
    .find(part => part.type === 'timeZoneName')?.value;
  return timeZoneName ? `${dateStr} ${timeZoneName}` : dateStr;
}

export function MaintenanceBanner() {
  const trpc = useTRPC();
  const { data: windows } = useQuery(trpc.maintenance.active.queryOptions());

  if (!windows || windows.length === 0) return null;

  return (
    <div className="flex flex-col gap-2 px-4 pt-4">
      {windows.map(window => {
        const upcoming = new Date(window.starts_at).getTime() > Date.now();
        return (
          <Banner key={window.id} color="amber" role="status">
            <Banner.Icon>
              <CalendarClock />
            </Banner.Icon>
            <Banner.Content>
              <Banner.Title>
                {upcoming ? 'Scheduled maintenance' : 'Maintenance in progress'}: {window.title}
              </Banner.Title>
              <Banner.Description>
                {formatLocal(window.starts_at)} – {formatLocal(window.ends_at)}. Affected services:{' '}
                {window.affected_services.join(', ')}.{window.body ? ` ${window.body}` : ''}
              </Banner.Description>
            </Banner.Content>
          </Banner>
        );
      })}
    </div>
  );
}
