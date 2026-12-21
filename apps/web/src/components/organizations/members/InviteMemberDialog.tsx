'use client';

import { useEffect, useRef, useState, useMemo } from 'react';
import * as z from 'zod';
import { Button } from '@/components/ui/button';
import { LockableContainer } from '../LockableContainer';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { hasInviteSeatCapacity } from '@kilocode/app-shared/organizations';
import { Loader2, ChevronDown } from 'lucide-react';
import { toast } from 'sonner';
import {
  useIsKiloAdmin,
  useUserOrganizationRole,
} from '@/components/organizations/OrganizationContext';
import {
  useInviteMember,
  useOrganizationSeatUsage,
  useOrganizationWithMembers,
} from '@/app/api/organizations/hooks';
import { usePostHog } from 'posthog-js/react';

// The procedure's own address rule: syntax plus the 254-character maximum a
// mail system delivers. Kept beside the field so an over-length address is
// reported before the round trip, not as a server rejection toast.
const emailSchema = z
  .email({ message: 'Please enter a valid email address' })
  .max(254, 'Email address must be 254 characters or fewer');

/**
 * The field's own sentence for an address it cannot send: the rule above writes
 * each one, so a well-formed but over-length address names its length instead of
 * being called invalid. `null` means the field may send.
 */
export function inviteEmailErrorMessage(value: string): string | null {
  const result = emailSchema.safeParse(value.trim());
  if (result.success) return null;
  return result.error.issues[0]?.message ?? 'Please enter a valid email address';
}

/**
 * Success copy for the invite mutation. The invitation is created but the email
 * is sent asynchronously through the outbox, so the copy must say "created", not
 * "sent".
 */
export const INVITE_SUCCESS_MESSAGE = 'Invite created';

const ROLE_LABELS = {
  owner: 'Owner',
  admin: 'Admin',
  member: 'Member',
  billing_manager: 'Billing Manager',
} as const;

// Business rules for inviting members:
// - Owners and Kilo admins can invite anyone
// - Admins can invite anyone except an owner
// - Billing managers can invite members only
// - Members cannot invite anyone
const getAvailableInviteRoles = (
  currentUserRole: OrganizationRole,
  isKiloAdmin: boolean
): OrganizationRole[] => {
  if (isKiloAdmin || currentUserRole === 'owner')
    return ['owner', 'admin', 'member', 'billing_manager'];
  if (currentUserRole === 'admin') return ['admin', 'member', 'billing_manager'];
  if (currentUserRole === 'billing_manager') return ['member'];

  return [];
};

type InviteMemberDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
  onMemberInvited: () => void;
};

/**
 * Capture properties for `organization_member_invited`: `role` only. The old
 * form also captured the organization id and the invitee email; do not
 * restore it — the catalog schema allows `role` only and the deny-list
 * forbids the email.
 */
export function organizationMemberInvitedCaptureProperties(role: OrganizationRole): {
  role: OrganizationRole;
} {
  return { role };
}

export function InviteMemberDialog({
  open,
  onOpenChange,
  organizationId,
  onMemberInvited,
}: InviteMemberDialogProps) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<OrganizationRole>('member');
  const [isEmailFocused, setIsEmailFocused] = useState(false);
  /** The invite link, shown once: the member list stops carrying it after Phase 2. */
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  // Every open is one attempt. A success that arrives after the dialog closed
  // (or reopened) must not write its link into the next occurrence.
  const openAttemptRef = useRef(0);
  const openRef = useRef(open);
  useEffect(() => {
    if (open === openRef.current) return;
    openRef.current = open;
    openAttemptRef.current += 1;
    if (open) setCreatedInviteUrl(null);
  }, [open]);
  const posthog = usePostHog();

  const currentUserRole = useUserOrganizationRole();
  const isKiloAdmin = useIsKiloAdmin();
  const { data: seatUsage } = useOrganizationSeatUsage(organizationId);
  const { data: organizationData } = useOrganizationWithMembers(organizationId);

  const availableRoles = useMemo(() => {
    return getAvailableInviteRoles(currentUserRole, isKiloAdmin);
  }, [currentUserRole, isKiloAdmin]);
  const canInviteMembers = availableRoles.length > 0;

  const isEmailValid = useMemo(() => {
    if (!email.trim()) return false;
    return inviteEmailErrorMessage(email) === null;
  }, [email]);

  const shouldShowEmailError = useMemo(() => {
    return email.trim().length > 0 && !isEmailFocused && !isEmailValid;
  }, [email, isEmailFocused, isEmailValid]);

  const inviteMemberMutation = useInviteMember();

  // Calculate remaining seats
  const usedSeats = seatUsage?.usedSeats || 0;
  const totalSeats = seatUsage?.totalSeats || 0;
  const isOrgEnterprise = organizationData?.plan === 'enterprise';
  // Seat capacity only gates seat-consuming roles when seat requirements apply.
  const seatCapacityAvailable = hasInviteSeatCapacity({
    plan: organizationData?.plan,
    requireSeats: organizationData?.require_seats,
    usedSeats,
    totalSeats,
  });
  const isSeatConsumingRole = role !== 'billing_manager';
  const hasSeatsAvailable = seatCapacityAvailable || !isSeatConsumingRole;

  const handleInviteMember = () => {
    if (!canInviteMembers) {
      toast.error('Only organization owners and billing managers can invite members');
      return;
    }

    if (!email.trim()) {
      toast.error('Please enter an email address');
      return;
    }

    if (!isEmailValid) {
      toast.error(inviteEmailErrorMessage(email) ?? 'Please enter a valid email address');
      return;
    }

    // The attempt that owns this request; a later open starts a new one.
    const attempt = openAttemptRef.current;
    inviteMemberMutation.mutate(
      {
        organizationId,
        email: email.trim(),
        role,
      },
      {
        onSuccess: result => {
          // The invite exists, so the list must refresh even when the dialog
          // that started it is gone.
          onMemberInvited();
          if (attempt !== openAttemptRef.current) return;
          toast.success(INVITE_SUCCESS_MESSAGE);
          setCreatedInviteUrl(result.acceptInviteUrl);
          handleReset();
          // Compatibility: keep capture properties to `role` only. The old form
          // also sent the organization id and the email; do not restore it.
          posthog?.capture(
            'organization_member_invited',
            organizationMemberInvitedCaptureProperties(role)
          );
        },
        onError: error => {
          toast.error(error instanceof Error ? error.message : 'Failed to invite member');
        },
      }
    );
  };

  const handleReset = () => {
    setEmail('');
    // Reset to the first available role, or 'member' if available
    const defaultRole = availableRoles.includes('member')
      ? 'member'
      : availableRoles[0] || 'member';
    setRole(defaultRole);
  };

  const handleClose = () => {
    openAttemptRef.current += 1;
    onOpenChange(false);
    setCreatedInviteUrl(null);
    handleReset();
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <LockableContainer>
        <DialogContent className="sm:max-w-[600px]">
          <DialogHeader>
            <DialogTitle>Invite Member</DialogTitle>
            <DialogDescription className="text-pretty">
              {organizationData?.parent_organization_id
                ? 'Invite someone who is already a member of the parent organization. They will receive an email with instructions to join.'
                : 'Send an invitation to join this team. They will receive an email with instructions to join.'}
            </DialogDescription>
          </DialogHeader>

          {createdInviteUrl !== null && (
            <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
              <p className="text-sm">
                Invitation created. Share this link if the email does not arrive:
              </p>
              <div className="flex items-center gap-2">
                <Input readOnly value={createdInviteUrl} aria-label="Invitation link" />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(createdInviteUrl).then(
                      () => toast.success('Invite link copied'),
                      () => toast.error('Failed to copy invite link')
                    );
                  }}
                >
                  Copy link
                </Button>
              </div>
            </div>
          )}

          <div className="grid py-2">
            <div className="flex items-start gap-4">
              <div className="flex-1 space-y-2">
                <Label htmlFor="email">Email Address</Label>
                <div className="flex min-h-[60px] flex-col justify-start">
                  <Input
                    id="email"
                    type="email"
                    placeholder="Enter email address..."
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    onFocus={() => setIsEmailFocused(true)}
                    onBlur={() => setIsEmailFocused(false)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        handleInviteMember();
                      }
                    }}
                    aria-invalid={shouldShowEmailError}
                    aria-describedby={shouldShowEmailError ? 'invite-email-error' : undefined}
                    className={shouldShowEmailError ? 'border-red-500 focus:border-red-500' : ''}
                    disabled={!hasSeatsAvailable}
                  />
                </div>
              </div>

              <div className="w-32 space-y-2">
                <span className="text-sm leading-none font-medium">Role</span>
                <div className="flex min-h-[60px] flex-col justify-start">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="outline"
                        size="sm"
                        className="flex h-10 items-center justify-between gap-2 px-3"
                        disabled={inviteMemberMutation.isPending}
                        aria-label={`Role: ${ROLE_LABELS[role]}`}
                      >
                        {ROLE_LABELS[role]}
                        <ChevronDown className="h-3 w-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {(['owner', 'admin', 'member', 'billing_manager'] as const).map(
                        (roleOption: OrganizationRole) => {
                          const isAvailable = availableRoles.includes(roleOption);
                          const isSelected = role === roleOption;

                          return (
                            <DropdownMenuItem
                              key={roleOption}
                              onClick={() => isAvailable && setRole(roleOption)}
                              disabled={inviteMemberMutation.isPending || !isAvailable}
                            >
                              {ROLE_LABELS[roleOption]}
                              {isSelected && (
                                <span className="text-muted-foreground ml-2">(selected)</span>
                              )}
                            </DropdownMenuItem>
                          );
                        }
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            </div>

            {shouldShowEmailError && (
              <div className="rounded-md border border-red-800 bg-red-950/30 p-3">
                <div className="flex items-center gap-2">
                  <svg
                    className="h-4 w-4 flex-shrink-0 text-red-400"
                    fill="currentColor"
                    viewBox="0 0 20 20"
                  >
                    <path
                      fillRule="evenodd"
                      d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7 4a1 1 0 11-2 0 1 1 0 012 0zm-1-9a1 1 0 00-1 1v4a1 1 0 102 0V6a1 1 0 00-1-1z"
                      clipRule="evenodd"
                    />
                  </svg>
                  <p id="invite-email-error" className="text-sm text-red-300" role="alert">
                    {inviteEmailErrorMessage(email) ?? 'Please enter a valid email address'}
                  </p>
                </div>
              </div>
            )}

            {!seatCapacityAvailable && !isOrgEnterprise && (
              <div className="rounded-md border border-amber-800 bg-amber-950/30 p-3">
                <p className="text-sm text-amber-300">
                  {availableRoles.includes('billing_manager')
                    ? `All seats are in use (${usedSeats}/${totalSeats}). You can still invite billing managers, who don't consume a seat.`
                    : `All seats are in use (${usedSeats}/${totalSeats}). Ask an organization owner to add seats before inviting more members.`}
                </p>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={handleClose}
              disabled={inviteMemberMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={handleInviteMember}
              disabled={
                !isEmailValid ||
                inviteMemberMutation.isPending ||
                !canInviteMembers ||
                !hasSeatsAvailable
              }
            >
              {inviteMemberMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Send Invitation
            </Button>
          </DialogFooter>
        </DialogContent>
      </LockableContainer>
    </Dialog>
  );
}
