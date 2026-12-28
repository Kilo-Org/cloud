'use client';

import { useQuery } from '@tanstack/react-query';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { AnimatedDollars } from '@/components/organizations/AnimatedDollars';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';

export default function ProfileCreditsCounter() {
  const trpc = useTRPC();
  const { isPending, error, data } = useQuery(trpc.user.getCreditSummary.queryOptions({}));

  if (isPending) {
    return (
      <Skeleton
        className="h-9 w-24"
        role="status"
        aria-label="Loading credit balance"
        data-testid="profile-credits-loading"
      />
    );
  }

  if (error) {
    return (
      <span
        role="alert"
        className="text-muted-foreground inline-block text-3xl font-bold tabular-nums"
      >
        <span aria-hidden="true">—</span>
        <span className="sr-only">Credit balance unavailable</span>
      </span>
    );
  }

  return (
    <AnimatedDollars
      dollars={fromMicrodollars(data.totalBalance_mUsd)}
      className="text-foreground text-3xl font-bold tabular-nums"
    />
  );
}
