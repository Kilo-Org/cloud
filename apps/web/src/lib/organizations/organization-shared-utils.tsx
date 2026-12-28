import { ORGANIZATION_ROLE_LABELS } from '@kilocode/app-shared/organizations';
import { Crown, ShieldCheck, User, Wallet } from 'lucide-react';

export const getRoleIcon = (role: string) => {
  switch (role) {
    case 'owner':
      return <Crown className="text-status-warning-icon size-3 shrink-0" aria-hidden="true" />;
    case 'admin':
      return <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />;
    case 'billing_manager':
      return <Wallet className="text-status-neutral-icon size-3 shrink-0" aria-hidden="true" />;
    case 'member':
    default:
      return <User className="text-status-neutral-icon size-3 shrink-0" aria-hidden="true" />;
  }
};

export const getRoleBadgeVariant = (role: string) => {
  switch (role) {
    case 'owner':
      return 'warning' as const;
    case 'admin':
      return 'secondary-outline' as const;
    case 'billing_manager':
      return 'secondary' as const;
    case 'member':
    default:
      return 'outline' as const;
  }
};

export const getRoleLabel = (role: string): string => {
  return Object.hasOwn(ORGANIZATION_ROLE_LABELS, role)
    ? ORGANIZATION_ROLE_LABELS[role as keyof typeof ORGANIZATION_ROLE_LABELS]
    : ORGANIZATION_ROLE_LABELS.member;
};
