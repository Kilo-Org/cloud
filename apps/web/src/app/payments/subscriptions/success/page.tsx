import React from 'react';
import { StripeSessionStatusChecker } from '@/components/payment/StripeSessionStatusChecker';
import { getServerComponentUserOrRedirect } from '@/lib/auth/server-component-auth';
import { organizationsSubscriptionRouter } from '@/routers/organizations/organization-subscription-router';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { STRIPE_SUB_QUERY_STRING_KEY } from '@kilocode/web-shared/lib/organizations/constants';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import assert from 'assert';
import { redirect } from 'next/navigation';

const TRANSIENT_TRPC_CODES = new Set([
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

function isTerminalTRPCError(error: unknown): boolean {
  return error instanceof TRPCError && !TRANSIENT_TRPC_CODES.has(error.code);
}

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { auth } = await getServerComponentUserOrRedirect();
  const params = await searchParams;
  const sessionId = params[STRIPE_SUB_QUERY_STRING_KEY];
  const organizationId = params['organizationId'];
  assert(sessionId && typeof sessionId === 'string');
  assert(organizationId && typeof organizationId === 'string');

  const parsedOrganizationId = canonicalOrganizationIdSchema.safeParse(organizationId);
  if (!parsedOrganizationId.success) {
    redirect('/organizations');
  }
  const canonicalOrganizationId = parsedOrganizationId.data;

  try {
    const context = await createTRPCContext({ resolvedAuth: auth });
    await organizationsSubscriptionRouter
      .createCaller(context)
      .getByStripeSessionId({ organizationId: canonicalOrganizationId, sessionId });
  } catch (error) {
    if (!isTerminalTRPCError(error)) {
      return (
        <StripeSessionStatusChecker
          organizationId={canonicalOrganizationId}
          sessionId={sessionId}
        />
      );
    }
  }

  redirect(`/organizations/${canonicalOrganizationId}`);
}
