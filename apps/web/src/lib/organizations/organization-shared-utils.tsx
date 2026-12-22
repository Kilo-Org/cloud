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

export const getRoleLabel = (role: string) => {
  switch (role) {
    case 'owner':
      return 'Owner';
    case 'admin':
      return 'Admin';
    case 'billing_manager':
      return 'Billing Manager';
    case 'member':
      return 'Member';
    default:
      return 'Member';
  }
};
