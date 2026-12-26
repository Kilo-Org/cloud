'use client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { BooleanBadge } from '@/components/ui/boolean-badge';
import {
  useUpdateOrganizationName,
  useUpdateCompanyDomain,
  useOrganizationWithMembers,
  useUpdateSuppressTrialMessaging,
  useUpdateKiloEncrypt,
  useUpdateGitHubEgressEnabled,
  useUpdateAllowNonSsoSignInMethods,
} from '@/app/api/organizations/hooks';
import type { OrganizationWithMembersResponse } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  normalizeCompanyDomain,
  isValidDomain,
} from '@kilocode/web-shared/lib/organizations/company-domain';
import { ErrorCard } from '@/components/ErrorCard';
import { LoadingCard } from '@/components/LoadingCard';
import { AnimatedDollars } from './AnimatedDollars';
import { useState } from 'react';
import {
  Edit,
  Check,
  X,
  PiggyBank,
  Building2,
  ExternalLink,
  Bell,
  Plus,
  Clock,
} from 'lucide-react';
import {
  useCanManageOrganizationBilling,
  useIsKiloAdmin,
} from '@/components/organizations/OrganizationContext';
import BuyOrganizationCreditsDialog from '@/components/payment/BuyOrganizationCreditsDialog';
import { SeatsRequirementDialog } from '@/app/admin/components/OrganizationAdmin/SeatsRequirementDialog';
import { PlanDialog } from '@/app/admin/components/OrganizationAdmin/PlanDialog';
import { AdminViewOrganizationButton } from '@/app/admin/support-access/AdminViewOrganizationButton';
import { TrialEndDateDialog } from '@/app/admin/components/OrganizationAdmin/TrialEndDateDialog';
import { OssSponsorshipDialog } from '@/app/admin/components/OrganizationAdmin/OssSponsorshipDialog';
import { Badge } from '@/components/ui/badge';
import Link from 'next/link';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { hasVisibleText } from '@kilocode/app-shared/text';
import { formatDollars, formatIsoDateTime_IsoOrderNoSeconds } from '@/lib/utils';
import { SpendingAlertsModal } from './SpendingAlertsModal';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useExpiringCredits } from './useExpiringCredits';
import { useAdminOrganizationHierarchy } from '@/app/admin/api/organizations/hooks';
import { OrganizationSalesDemoResetButton } from './OrganizationSalesDemoResetButton';
import { isSalesDemoOrganizationSettings } from '@/lib/organizations/sales-demo-sort';
import { OSS_TIER_CONFIG, isOssTier } from '@/lib/oss-sponsorship/constants';

const formatDate = (dateString: string) => {
  return new Date(dateString).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

type InnerProps = {
  info: OrganizationWithMembersResponse;
  className?: string;
  showAdminControls: boolean;
};

type OrganizationHierarchySummary = {
  id: string;
  name: string;
};

type OrganizationHierarchySectionProps = {
  parent: OrganizationHierarchySummary | null;
};

function OrganizationHierarchySection({ parent }: OrganizationHierarchySectionProps) {
  if (!parent) {
    return null;
  }

  return (
    <section className="border-b border-border pb-4">
      <div className="mt-3 space-y-3">
        {parent ? (
          <div className="space-y-1">
            <p className="text-sm text-foreground">
              Parent organization:{' '}
              <Link
                href={`/admin/organizations/${encodeURIComponent(parent.id)}`}
                className="text-link hover:text-link-hover inline-flex items-center gap-1 font-medium underline-offset-4 hover:underline"
              >
                {parent.name}
              </Link>
              .
            </p>
            <p className="text-muted-foreground text-sm">
              Most child organization management should happen through the parent organization.
            </p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function ChildOrganizationsCard({ organizationId }: { organizationId: string }) {
  const hierarchyQuery = useAdminOrganizationHierarchy(organizationId, true);
  const childOrganizations = hierarchyQuery.data?.children ?? [];

  if (childOrganizations.length === 0) {
    return null;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Child Organizations</CardTitle>
        <CardDescription>
          This organization is the parent of {childOrganizations.length} child organization
          {childOrganizations.length === 1 ? '' : 's'}:
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="space-y-1.5">
          {childOrganizations.map(childOrganization => (
            <Link
              key={childOrganization.id}
              href={`/admin/organizations/${encodeURIComponent(childOrganization.id)}`}
              className="hover:bg-surface-hover flex items-center justify-between gap-3 rounded-md py-1.5 text-sm transition-colors"
            >
              <span className="truncate font-medium">{childOrganization.name}</span>
            </Link>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function Inner(props: InnerProps) {
  const { info, className, showAdminControls } = props;
  const {
    id,
    name,
    created_at,
    updated_at,
    total_microdollars_acquired,
    microdollars_used,
    deleted_at,
    auto_top_up_enabled,
  } = info;

  const [isEditing, setIsEditing] = useState(false);
  const [editedName, setEditedName] = useState(name);
  const [isEditingDomain, setIsEditingDomain] = useState(false);
  const [editedDomain, setEditedDomain] = useState(info.company_domain ?? '');
  const [domainError, setDomainError] = useState<string | null>(null);
  const [seatsDialogOpen, setSeatsDialogOpen] = useState(false);
  const [pendingSeatsValue, setPendingSeatsValue] = useState<boolean | null>(null);
  const [planDialogOpen, setPlanDialogOpen] = useState(false);
  const [trialEndDateDialogOpen, setTrialEndDateDialogOpen] = useState(false);
  const [isSpendingAlertsModalOpen, setIsSpendingAlertsModalOpen] = useState(false);
  const [ossSponsorshipDialogOpen, setOssSponsorshipDialogOpen] = useState(false);
  const updateOrganizationName = useUpdateOrganizationName();
  const updateCompanyDomain = useUpdateCompanyDomain();
  const updateSuppressTrialMessaging = useUpdateSuppressTrialMessaging();
  const updateKiloEncrypt = useUpdateKiloEncrypt();
  const updateGitHubEgressEnabled = useUpdateGitHubEgressEnabled();
  const updateAllowNonSsoSignInMethods = useUpdateAllowNonSsoSignInMethods();

  const isKiloAdmin = useIsKiloAdmin();
  const canManageBilling = useCanManageOrganizationBilling();
  const expiringCreditGroups = useExpiringCredits(id, { enabled: canManageBilling });

  const handleSave = async () => {
    // The button is disabled for a name without visible characters, but the
    // field's Enter key reaches this handler directly.
    if (!hasVisibleText(editedName)) {
      return;
    }
    if (editedName.trim() === name) {
      setIsEditing(false);
      return;
    }

    try {
      await updateOrganizationName.mutateAsync({
        organizationId: id,
        name: editedName.trim(),
      });
      setIsEditing(false);
    } catch (error) {
      console.error('Failed to update organization name:', error);
      // Reset to original name on error
      setEditedName(name);
    }
  };

  const handleStartEdit = () => {
    setEditedName(name);
    setIsEditing(true);
  };

  const handleCancel = () => {
    setEditedName(name);
    setIsEditing(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      void handleSave();
    } else if (e.key === 'Escape') {
      handleCancel();
    }
  };

  const handleDomainSave = async () => {
    setDomainError(null);
    const normalized = normalizeCompanyDomain(editedDomain);

    if (normalized === (info.company_domain ?? null)) {
      setEditedDomain(info.company_domain ?? '');
      setIsEditingDomain(false);
      return;
    }

    if (normalized && !isValidDomain(normalized)) {
      setDomainError('Please enter a valid domain (e.g. acme.com)');
      return;
    }

    try {
      await updateCompanyDomain.mutateAsync({
        organizationId: id,
        company_domain: normalized,
      });
      setEditedDomain(normalized ?? '');
      setIsEditingDomain(false);
    } catch (error) {
      console.error('Failed to update company domain:', error);
      setEditedDomain(info.company_domain ?? '');
    }
  };

  const handleStartDomainEdit = () => {
    setEditedDomain(info.company_domain ?? '');
    setDomainError(null);
    setIsEditingDomain(true);
  };

  const handleDomainCancel = () => {
    setEditedDomain(info.company_domain ?? '');
    setDomainError(null);
    setIsEditingDomain(false);
  };

  const handleDomainKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      void handleDomainSave();
    } else if (e.key === 'Escape') {
      handleDomainCancel();
    }
  };

  const isInAdminDashboard = isKiloAdmin && showAdminControls;
  const hierarchyQuery = useAdminOrganizationHierarchy(id, isInAdminDashboard);

  const handleSeatsRequirementEdit = () => {
    setPendingSeatsValue(!info.require_seats);
    setSeatsDialogOpen(true);
  };

  const handlePlanEdit = () => {
    setPlanDialogOpen(true);
  };

  const handleTrialEndDateEdit = () => {
    setTrialEndDateDialogOpen(true);
  };

  const handleSuppressTrialMessagingToggle = async () => {
    try {
      await updateSuppressTrialMessaging.mutateAsync({
        organizationId: id,
        suppress_trial_messaging: !info.settings?.suppress_trial_messaging,
      });
    } catch (error) {
      console.error('Failed to toggle suppress trial messaging:', error);
    }
  };

  const handleKiloEncryptToggle = async () => {
    try {
      await updateKiloEncrypt.mutateAsync({
        organizationId: id,
        kilo_encrypt: !info.settings?.kilo_encrypt,
      });
    } catch (error) {
      console.error('Failed to toggle AI Guardrails:', error);
    }
  };

  const handleGitHubEgressEnabledToggle = async () => {
    try {
      await updateGitHubEgressEnabled.mutateAsync({
        organizationId: id,
        github_egress_enabled: !info.settings?.github_egress_enabled,
      });
    } catch (error) {
      console.error('Failed to toggle GitHub Egress:', error);
    }
  };

  const handleAllowNonSsoSignInMethodsToggle = async () => {
    try {
      await updateAllowNonSsoSignInMethods.mutateAsync({
        organizationId: id,
        allow_non_sso_sign_in_methods: !info.settings?.allow_non_sso_sign_in_methods,
      });
    } catch (error) {
      console.error('Failed to toggle non-SSO sign-in methods:', error);
    }
  };

  return (
    <Card className={className}>
      <CardHeader>
        <div className="flex items-center justify-between gap-2">
          <CardTitle>
            <Building2 className="mr-2 inline h-5 w-5" />
            Organization Information
          </CardTitle>
          {!showAdminControls && (
            <OrganizationSalesDemoResetButton
              organizationId={id}
              isSalesDemo={isSalesDemoOrganizationSettings(info.settings)}
            />
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {isInAdminDashboard && hierarchyQuery.data ? (
          <OrganizationHierarchySection parent={hierarchyQuery.data.parent} />
        ) : null}
        <div>
          <label className="text-muted-foreground text-sm font-medium">Name</label>
          {isEditing ? (
            <div className="mt-1 flex items-center gap-2">
              <Input
                value={editedName}
                onChange={e => setEditedName(e.target.value)}
                onKeyDown={handleKeyDown}
                className="text-lg font-semibold"
                autoFocus
                disabled={updateOrganizationName.isPending}
              />
              <Button
                size="sm"
                variant="ghost"
                onClick={handleSave}
                disabled={updateOrganizationName.isPending || !hasVisibleText(editedName)}
                className="h-8 w-8 p-0"
                aria-label="Save organization name"
              >
                <Check className="h-4 w-4 text-green-400" />
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={handleCancel}
                disabled={updateOrganizationName.isPending}
                className="h-8 w-8 p-0"
                aria-label="Cancel editing organization name"
              >
                <X className="h-4 w-4 text-red-400" />
              </Button>
            </div>
          ) : (
            <div className="mt-1 flex items-center gap-2">
              <p className="text-lg font-semibold">{name}</p>
              {canManageBilling && (
                <button
                  onClick={handleStartEdit}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                  title="Edit organization name"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>
        <div>
          <label className="text-muted-foreground text-sm font-medium">Company Domain</label>
          {isEditingDomain ? (
            <div className="mt-1">
              <div className="flex items-center gap-2">
                <Input
                  value={editedDomain}
                  onChange={e => {
                    setEditedDomain(e.target.value);
                    setDomainError(null);
                  }}
                  onKeyDown={handleDomainKeyDown}
                  className={`text-lg font-semibold ${domainError ? 'border-red-400' : ''}`}
                  autoFocus
                  placeholder="e.g. acme.com"
                  disabled={updateCompanyDomain.isPending}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={handleDomainSave}
                  disabled={updateCompanyDomain.isPending}
                  className="h-8 w-8 p-0"
                  aria-label="Save company domain"
                >
                  <Check className="h-4 w-4 text-green-400" />
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={handleDomainCancel}
                  disabled={updateCompanyDomain.isPending}
                  className="h-8 w-8 p-0"
                  aria-label="Cancel editing company domain"
                >
                  <X className="h-4 w-4 text-red-400" />
                </Button>
              </div>
              {domainError && <p className="mt-1 text-sm text-red-400">{domainError}</p>}
            </div>
          ) : (
            <div className="mt-1 flex items-center gap-2">
              <p className="text-lg font-semibold">
                {info.company_domain || (
                  <span className="text-muted-foreground text-sm">Not set</span>
                )}
              </p>
              {canManageBilling && (
                <button
                  onClick={handleStartDomainEdit}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                  title="Edit company domain"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>
        {canManageBilling && (
          <div>
            <span className="text-muted-foreground text-sm font-medium">
              <PiggyBank className="mr-1 inline h-4 w-4" />
              Balance
            </span>{' '}
            <div className="mt-1 flex items-center gap-2">
              <AnimatedDollars
                dollars={fromMicrodollars(total_microdollars_acquired - microdollars_used)}
                className="text-2xl font-semibold"
              />
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      onClick={() => setIsSpendingAlertsModalOpen(true)}
                      className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                      aria-label="Configure low balance alerts"
                    >
                      <Bell className="text-muted-foreground hover:text-foreground h-4 w-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>Configure Low Balance Alert</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
              {auto_top_up_enabled && (
                <Link
                  href={`/organizations/${id}/payment-details`}
                  className="text-muted-foreground hover:text-foreground text-sm hover:underline"
                >
                  Auto Top-up: On
                </Link>
              )}
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-4">
              <BuyOrganizationCreditsDialog organizationId={id} />
              <Button variant="outline" className="whitespace-nowrap">
                <Link href={`/organizations/${id}/payment-details`}>View Payments</Link>
              </Button>
            </div>
            {expiringCreditGroups.map(group => (
              <div
                key={group.expiry_date}
                className="mt-2 flex items-center gap-1 text-sm text-amber-600"
              >
                <Clock className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {formatDollars(fromMicrodollars(group.balance_mUsd))} expiring at{' '}
                  {formatIsoDateTime_IsoOrderNoSeconds(group.expiry_date)}
                </span>
              </div>
            ))}
          </div>
        )}
        {isInAdminDashboard && (
          <>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Quick Actions</label>
              <div className="mt-1">
                <Button variant="outline" size="sm" asChild>
                  <AdminViewOrganizationButton organizationId={id} organizationName={name}>
                    <ExternalLink className="mr-2 h-4 w-4" />
                    View Organization Page
                  </AdminViewOrganizationButton>
                </Button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Seats Required</label>
              <div className="mt-1 flex items-center gap-2">
                <BooleanBadge positive={info.require_seats}>
                  {info.require_seats ? 'Yes' : 'No'}
                </BooleanBadge>
                <button
                  onClick={handleSeatsRequirementEdit}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                  title="Edit seats requirement"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Plan</label>
              <div className="mt-1 flex items-center gap-2">
                {info.plan ? (
                  <Badge variant="secondary" className="capitalize">
                    {info.plan}
                  </Badge>
                ) : (
                  <span className="text-muted-foreground text-sm">Not set</span>
                )}
                <button
                  onClick={handlePlanEdit}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                  title="Edit plan"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">
                Suppress Trial Messaging
              </label>
              <div className="mt-1 flex items-center gap-2">
                <BooleanBadge positive={info.settings?.suppress_trial_messaging ?? false}>
                  {info.settings?.suppress_trial_messaging ? 'Suppressed' : 'Showing'}
                </BooleanBadge>
                <button
                  onClick={handleSuppressTrialMessagingToggle}
                  disabled={updateSuppressTrialMessaging.isPending}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  title="Toggle trial messaging suppression"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">AI Guardrails</label>
              <div className="mt-1 flex items-center gap-2">
                <BooleanBadge positive={info.settings?.kilo_encrypt ?? false}>
                  {info.settings?.kilo_encrypt ? 'Enabled' : 'Disabled'}
                </BooleanBadge>
                <button
                  onClick={handleKiloEncryptToggle}
                  disabled={updateKiloEncrypt.isPending}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  title="Toggle AI Guardrails for this organization"
                  aria-label="Toggle AI Guardrails for this organization"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">GitHub Egress</label>
              <div className="mt-1 flex items-center gap-2">
                <BooleanBadge positive={info.settings?.github_egress_enabled ?? false}>
                  {info.settings?.github_egress_enabled ? 'Enabled' : 'Disabled'}
                </BooleanBadge>
                <button
                  onClick={handleGitHubEgressEnabledToggle}
                  disabled={updateGitHubEgressEnabled.isPending}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  title="Toggle GitHub Egress for this organization"
                  aria-label="Toggle GitHub Egress for this organization"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">
                Non-SSO Sign-in Methods for SSO Members
              </label>
              <div className="mt-1 flex items-center gap-2">
                <BooleanBadge positive={info.settings?.allow_non_sso_sign_in_methods ?? false}>
                  {info.settings?.allow_non_sso_sign_in_methods ? 'Allowed' : 'Not allowed'}
                </BooleanBadge>
                <button
                  onClick={handleAllowNonSsoSignInMethodsToggle}
                  disabled={updateAllowNonSsoSignInMethods.isPending}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
                  title="Toggle whether members of this organization's SSO domain can link other sign-in methods"
                  aria-label="Toggle whether members of this organization's SSO domain can link other sign-in methods"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">
                OSS Sponsorship Program
              </label>
              <div className="mt-1 flex items-center gap-2">
                {info.settings?.oss_sponsorship_tier ? (
                  <>
                    <Badge className="bg-green-500/20 text-green-400">
                      {isOssTier(info.settings.oss_sponsorship_tier)
                        ? OSS_TIER_CONFIG[info.settings.oss_sponsorship_tier].name
                        : `Tier ${info.settings.oss_sponsorship_tier}`}
                    </Badge>
                    {info.settings.oss_monthly_credit_amount_microdollars !== null &&
                      info.settings.oss_monthly_credit_amount_microdollars !== undefined &&
                      info.settings.oss_monthly_credit_amount_microdollars > 0 && (
                        <span className="text-muted-foreground text-sm">
                          $
                          {(
                            info.settings.oss_monthly_credit_amount_microdollars / 1_000_000
                          ).toFixed(0)}
                          /mo
                        </span>
                      )}
                  </>
                ) : (
                  <>
                    <Badge variant="secondary">Not enrolled</Badge>
                    <button
                      onClick={() => setOssSponsorshipDialogOpen(true)}
                      className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                      title="Enable OSS sponsorship"
                    >
                      <Plus className="text-muted-foreground hover:text-foreground h-4 w-4" />
                    </button>
                  </>
                )}
              </div>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Created</label>
              <p className="text-sm">{formatDate(created_at)}</p>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Last Updated</label>
              <p className="text-sm">{formatDate(updated_at)}</p>
            </div>
            <div>
              <label className="text-muted-foreground text-sm font-medium">Trial Ends at</label>
              <div className="mt-1 flex items-center gap-2">
                <p className="text-sm">
                  {info.free_trial_end_at ? formatDate(info.free_trial_end_at) : 'Not set'}
                </p>
                <button
                  onClick={handleTrialEndDateEdit}
                  className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                  title="Edit trial end date"
                >
                  <Edit className="text-muted-foreground hover:text-foreground h-4 w-4" />
                </button>
              </div>
            </div>
            {deleted_at && (
              <div>
                <label className="text-muted-foreground text-sm font-medium">Deleted</label>
                <p className="text-sm text-red-600">{formatDate(deleted_at)}</p>
              </div>
            )}
            <SeatsRequirementDialog
              organizationId={id}
              open={seatsDialogOpen}
              onOpenChange={setSeatsDialogOpen}
              pendingValue={pendingSeatsValue}
            />
            <PlanDialog
              organizationId={id}
              open={planDialogOpen}
              onOpenChange={setPlanDialogOpen}
              currentPlan={info.plan}
            />
            <TrialEndDateDialog
              organizationId={id}
              open={trialEndDateDialogOpen}
              onOpenChange={setTrialEndDateDialogOpen}
              currentTrialEndAt={info.free_trial_end_at ?? null}
            />
            <OssSponsorshipDialog
              organizationId={id}
              organizationName={name}
              open={ossSponsorshipDialogOpen}
              onOpenChange={setOssSponsorshipDialogOpen}
            />
          </>
        )}
      </CardContent>
      <SpendingAlertsModal
        open={isSpendingAlertsModalOpen}
        onOpenChange={setIsSpendingAlertsModalOpen}
        organizationId={id}
        settings={info.settings}
      />
    </Card>
  );
}

type Props = {
  organizationId: string;
  className?: string;
  showAdminControls?: boolean;
};
export function OrganizationInfoCard({
  organizationId,
  className,
  showAdminControls = false,
}: Props) {
  const { data, isLoading, error, refetch } = useOrganizationWithMembers(organizationId);

  if (isLoading) {
    const loadingCard = (
      <LoadingCard
        title="Organization Information"
        description="Loading organization details..."
        rowCount={3}
      />
    );
    return className ? <div className={className}>{loadingCard}</div> : loadingCard;
  }

  if (error) {
    const errorCard = (
      <ErrorCard
        title="Organization Information"
        description="Error loading organization details"
        error={error}
        onRetry={() => refetch()}
      />
    );
    return className ? <div className={className}>{errorCard}</div> : errorCard;
  }

  if (!data) {
    return (
      <Card className={className}>
        <CardHeader>
          <CardTitle>Organization Information</CardTitle>
          <CardDescription>Organization not found</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground text-sm">No organization data available</p>
        </CardContent>
      </Card>
    );
  }

  return <Inner info={data} className={className} showAdminControls={showAdminControls} />;
}
