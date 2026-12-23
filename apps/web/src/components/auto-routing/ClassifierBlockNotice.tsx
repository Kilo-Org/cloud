'use client';

import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { TriangleAlert } from 'lucide-react';
import React from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useTRPC } from '@/lib/trpc/utils';
import type { RootRouter } from '@/routers/root-router';

type ClassifierBlock = NonNullable<
  inferRouterOutputs<RootRouter>['autoRouting']['getClassifierBlock']
>;

function BlockReason({ block }: { block: ClassifierBlock }) {
  switch (block.reason) {
    case 'inference_region':
      return 'The classifier cannot be limited to an inference region.';
    case 'openrouter_disabled':
      return 'The classifier needs OpenRouter, which is off in Advanced policies.';
    case 'model_access':
      return (
        <>
          Your model, provider or data collection settings block the classifier,{' '}
          <code className="break-words">{block.model}</code>.
        </>
      );
  }
}

export function ClassifierBlockAlert({ block }: { block: ClassifierBlock }) {
  return (
    <Alert variant="warning">
      <TriangleAlert aria-hidden />
      <AlertTitle>Auto routing cannot classify requests</AlertTitle>
      <AlertDescription>
        <p>
          <BlockReason block={block} /> Auto and custom routers use a fallback model.
        </p>
      </AlertDescription>
    </Alert>
  );
}

export function ClassifierBlockNotice({ organizationId }: { organizationId: string }) {
  const trpc = useTRPC();
  // Settings on the other tabs decide the answer, so each visit checks again.
  const { data: block } = useQuery(
    trpc.autoRouting.getClassifierBlock.queryOptions({ organizationId }, { staleTime: 0 })
  );
  return block ? <ClassifierBlockAlert block={block} /> : null;
}
