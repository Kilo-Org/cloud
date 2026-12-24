'use client';

import { useQuery } from '@tanstack/react-query';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { AnimatedDollars } from '@/components/organizations/AnimatedDollars';
import { useTRPC } from '@/lib/trpc/utils';

export default function ProfileCreditsCounter() {
  const trpc = useTRPC();
  const { isPending, error, data } = useQuery(trpc.user.getCreditSummary.queryOptions({}));

  if (isPending || error) {
    // To prevent layout shift, we render a placeholder
    return <span className="invisible text-3xl font-bold">$0.00</span>;
  }

  return (
    <AnimatedDollars
      dollars={fromMicrodollars(data.totalBalance_mUsd)}
      className="text-foreground text-3xl font-bold"
    />
  );
}
