'use client';

import { useQuery } from '@tanstack/react-query';
import { Card, CardContent } from '@/components/ui/card';
import { PaymentMethodStatusBadge } from '@/components/admin/PaymentMethodStatusBadge';
import { UserStatusBadge } from '@/components/admin/UserStatusBadge';
import { CopyTextButton } from '@/components/admin/CopyEmailButton';
import { AnthropicUserProfileStatus } from '@/components/admin/AnthropicUserProfileStatus';
import { useTRPC } from '@/lib/trpc/utils';
import { formatDate } from '@/lib/admin-utils';
import type { UserDetailProps } from '@/types/admin';
import ResetAPIKeyButton from './ResetAPIKeyButton';
import ResetToMagicLinkLoginButton from './ResetToMagicLinkLoginButton';
import ClearUtsRecoveryButton from './ClearUtsRecoveryButton';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import SignOutBrowserSessionsButton from './SignOutBrowserSessionsButton';
import PersonalAccountDisabledToggle from './PersonalAccountDisabledToggle';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import Link from 'next/link';
import { AlertTriangle, Info, SquareArrowOutUpRight, Webhook } from 'lucide-react';
import { createHash } from 'crypto';
import { getProviderById } from '@/lib/auth/provider-metadata';
import { Badge } from '@/components/ui/badge';

function getGravatarUrl(email: string, size: number = 80): string {
  const hash = createHash('md5').update(email.toLowerCase().trim()).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?s=${size}&d=mp`;
}

type UserAdminAccountInfoProps = UserDetailProps;

export function UserAdminAccountInfo(user: UserAdminAccountInfoProps) {
  const trpc = useTRPC();
  const recoveryState = user.uts_recovery_state;
  const { isPermissionResolved, isSuperadmin } = useAdminPermissions(recoveryState !== 'none');
  const anthropicStatus = useQuery(
    trpc.admin.users.pullAnthropicUserProfileStatus.queryOptions(
      { userId: user.id },
      { enabled: false, retry: false }
    )
  );
  const gravatarUrl = getGravatarUrl(user.google_user_email);
  const stripeUrl = `https://dashboard.stripe.com/${process.env.NODE_ENV === 'development' ? 'test/' : ''}customers/${user.stripe_customer_id}`;
  const hibpUrl = `https://haveibeenpwned.com/account/${encodeURIComponent(user.google_user_email)}`;

  return (
    <Card
      className={
        user.blocked_reason || user.is_blacklisted_by_domain ? 'border-red-500 bg-red-950/50' : ''
      }
    >
      <CardContent className="pt-6">
        {/* Top row: identity + badges/actions */}
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <img
              src={user.google_user_image_url}
              alt={user.google_user_name}
              className="h-12 w-12 rounded-full"
              onError={e => {
                const target = e.target as HTMLImageElement;
                target.src = '/default-avatar.svg';
              }}
            />
            <div>
              <h2 className="text-lg font-semibold leading-tight">{user.google_user_name}</h2>
              <div className="flex items-center gap-1">
                <span className="text-muted-foreground text-sm">{user.google_user_email}</span>
                <CopyTextButton text={user.google_user_email} />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <UserStatusBadge is_detail={true} user={user} />
            <PaymentMethodStatusBadge paymentMethodStatus={user.paymentMethodStatus} />
            <SignOutBrowserSessionsButton userId={user.id} />
            <ResetAPIKeyButton userId={user.id} />
            {!user.is_sso_protected_domain && <ResetToMagicLinkLoginButton userId={user.id} />}
            <Button variant="outline" size="sm" asChild>
              <Link href={`/admin/users/${encodeURIComponent(user.id)}/usage`}>View usage</Link>
            </Button>
            <Button variant="outline" size="sm" asChild>
              <Link href={`/admin/users/${encodeURIComponent(user.id)}/webhooks`}>
                <Webhook className="mr-1 h-3.5 w-3.5" />
                Webhooks
              </Link>
            </Button>
            <a
              href={stripeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-purple-950 px-2.5 py-1.5 text-xs font-medium text-purple-200 transition-colors hover:bg-purple-900"
            >
              Stripe
              <SquareArrowOutUpRight size={12} />
            </a>
            <a
              href={hibpUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-orange-950 px-2.5 py-1.5 text-xs font-medium text-orange-200 transition-colors hover:bg-orange-900"
              title="Check if this email has been exposed in any data breaches"
            >
              HIBP
              <SquareArrowOutUpRight size={12} />
            </a>
            <img
              src={gravatarUrl}
              alt={`Gravatar for ${user.google_user_name}`}
              className="border-border h-7 w-7 rounded-full border"
              title="Gravatar"
            />
          </div>
        </div>

        {recoveryState !== 'none' && (
          <div
            role="status"
            className={
              recoveryState === 'quarantined'
                ? 'mt-4 flex flex-wrap items-start justify-between gap-3 rounded-md border border-red-500/50 bg-red-950/40 p-3'
                : 'mt-4 flex flex-wrap items-start justify-between gap-3 rounded-md border border-amber-500/50 bg-amber-950/30 p-3'
            }
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className={
                  recoveryState === 'quarantined'
                    ? 'mt-0.5 h-4 w-4 shrink-0 text-red-400'
                    : 'mt-0.5 h-4 w-4 shrink-0 text-amber-400'
                }
              />
              <div className="text-sm">
                {recoveryState === 'quarantined' ? (
                  <>
                    <Badge variant="destructive">Sign-in quarantined in UTS</Badge>
                    <p className="text-muted-foreground mt-1">
                      UTS refuses every sign-in for this account until its credential-recovery
                      quarantine is cleared.
                    </p>
                  </>
                ) : (
                  <>
                    <Badge variant="outline">UTS import refused</Badge>
                    <p className="text-muted-foreground mt-1">
                      UTS refused this account&apos;s latest copy for credential recovery. The
                      account may be quarantined; clearing answers that no clear is needed if it
                      is not.
                    </p>
                  </>
                )}
                <p className="text-muted-foreground">
                  {isPermissionResolved && !isSuperadmin && 'A superadmin must clear it.'}
                </p>
              </div>
            </div>
            {isSuperadmin && <ClearUtsRecoveryButton userId={user.id} />}
          </div>
        )}

        {/* Metadata grid */}
        <div className="border-border mt-6 grid grid-cols-2 gap-x-8 gap-y-5 border-t pt-6 sm:grid-cols-3 lg:grid-cols-4">
          <Field label="User ID" mono>
            {user.id} <CopyTextButton text={user.id} />
          </Field>
          <Field label="Email">
            {user.google_user_email} <CopyTextButton text={user.google_user_email} />
          </Field>
          <Field label="Login Methods">
            <UserLoginMethods methods={user.login_methods} />
          </Field>
          <Field label="Normalized Email">
            {user.normalized_email ?? <span className="text-muted-foreground">N/A</span>}
            {user.normalized_email ? <CopyTextButton text={user.normalized_email} /> : null}
          </Field>
          <Field label="Email Domain">
            {user.email_domain ?? <span className="text-muted-foreground">N/A</span>}
            {user.email_domain ? <CopyTextButton text={user.email_domain} /> : null}
          </Field>
          <Field label="Hosted Domain">
            {user.hosted_domain || 'N/A'}
            {user.hosted_domain ? <CopyTextButton text={user.hosted_domain} /> : null}
          </Field>
          <Field label="Created">{formatDate(user.created_at)}</Field>
          <Field label="Updated">{formatDate(user.updated_at)}</Field>
          <Field label="OpenRouter Upstream Safety ID" mono>
            {user.openrouter_upstream_safety_identifier ? (
              <>
                {user.openrouter_upstream_safety_identifier}
                <CopyTextButton text={user.openrouter_upstream_safety_identifier} />
              </>
            ) : (
              <span className="text-muted-foreground">N/A</span>
            )}
          </Field>
          <Field label="OpenRouter Downstream Safety ID" mono>
            {user.openrouter_downstream_safety_identifier ? (
              <>
                {user.openrouter_downstream_safety_identifier}
                <CopyTextButton text={user.openrouter_downstream_safety_identifier} />
              </>
            ) : (
              <span className="text-muted-foreground">N/A</span>
            )}
          </Field>
          <Field label="Vercel Downstream Safety ID" mono>
            {user.vercel_downstream_safety_identifier ? (
              <>
                {user.vercel_downstream_safety_identifier}
                <CopyTextButton text={user.vercel_downstream_safety_identifier} />
              </>
            ) : (
              <span className="text-muted-foreground">N/A</span>
            )}
          </Field>
          {user.anthropic_user_profile_id && (
            <Field label="Anthropic User Profile" mono className="sm:col-span-2">
              <div className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-1">
                  {user.anthropic_user_profile_id}
                  <CopyTextButton text={user.anthropic_user_profile_id} />
                </div>
                <AnthropicUserProfileStatus query={anthropicStatus} />
              </div>
            </Field>
          )}
          <Field
            label="Personal Account"
            tooltip="A personal account lets this user accrue usage under their own personal namespace. When disabled, they can't select their personal namespace in the clients or the web app. Either way, they can still join organizations."
          >
            <PersonalAccountDisabledToggle
              userId={user.id}
              initialValue={user.personal_account_disabled}
              isInOrganization={user.organization_memberships.length > 0}
            />
          </Field>
        </div>
      </CardContent>
    </Card>
  );
}

export function UserLoginMethods({ methods }: { methods: UserDetailProps['login_methods'] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {getLoginMethods(methods).map(({ metadata, email, source, emailRelation }) => {
        const diagnostic = getLoginMethodDiagnostic(emailRelation);
        return (
          <Badge
            key={`${metadata.id}:${email}`}
            variant={diagnostic.variant}
            className="max-w-full gap-1.5 font-normal"
            title={diagnostic.title}
          >
            {diagnostic.hasConflict ? <AlertTriangle className="size-3.5 shrink-0" /> : null}
            <span className="flex size-3.5 items-center justify-center [&>svg]:size-3.5">
              {metadata.icon}
            </span>
            <span>{metadata.name}</span>
            <span aria-hidden className="text-muted-foreground">
              ·
            </span>
            <span className="text-muted-foreground min-w-0 truncate font-mono" title={email}>
              {email}
            </span>
            {source === 'inferred' ? (
              <span className="text-muted-foreground text-[10px] uppercase tracking-wide">
                inferred
              </span>
            ) : null}
            {diagnostic.hasConflict ? (
              <span className="sr-only">Cross-account conflict</span>
            ) : null}
          </Badge>
        );
      })}
    </div>
  );
}

export function getLoginMethods(methods: UserDetailProps['login_methods']) {
  return methods.map(method => ({
    metadata: getProviderById(method.provider),
    email: method.email,
    source: method.source,
    emailRelation: method.email_relation,
  }));
}

export function getLoginMethodDiagnostic(emailRelation: 'primary' | 'different' | 'conflict') {
  const hasConflict = emailRelation === 'conflict';
  return {
    hasConflict,
    variant: hasConflict ? ('destructive' as const) : ('secondary' as const),
    title: hasConflict
      ? 'This email also resolves to another Kilo account. Email-first discovery will fail closed.'
      : undefined,
  };
}

function Field({
  label,
  mono,
  tooltip,
  className,
  children,
}: {
  label: string;
  mono?: boolean;
  className?: string;
  tooltip?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${className ?? ''}`}>
      <h4 className="text-muted-foreground flex items-center gap-1 text-xs font-medium">
        {label}
        {tooltip ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                className="text-muted-foreground/70 hover:text-foreground transition-colors"
                aria-label={`${label} info`}
              >
                <Info className="h-3 w-3" />
              </button>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs">{tooltip}</TooltipContent>
          </Tooltip>
        ) : null}
      </h4>
      <div
        className={`flex items-center gap-1 text-sm break-all ${mono ? 'font-mono text-xs' : ''}`}
      >
        {children}
      </div>
    </div>
  );
}
