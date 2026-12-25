'use client';

import type { AssumedRole } from '@/contexts/RoleTestingContext';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  ORGANIZATION_ROLE_LABELS,
  ORGANIZATION_ROLE_PRIORITY,
} from '@kilocode/app-shared/organizations';
import { Shield, X } from 'lucide-react';
import Link from 'next/link';

const ROLE_OPTIONS: { value: AssumedRole; label: string }[] = [
  { value: 'KILO ADMIN', label: 'Kilo Admin' },
  ...ORGANIZATION_ROLE_PRIORITY.map(role => ({
    value: role,
    label: ORGANIZATION_ROLE_LABELS[role],
  })),
];

type SidebarRoleTestingDropdownProps = {
  currentRole: AssumedRole;
  originalRole: OrganizationRole;
  onRoleChange: (role: AssumedRole) => void;
  onClose: () => void;
  organizationId: string;
};

export function SidebarRoleTestingDropdown({
  currentRole,
  originalRole,
  onRoleChange,
  onClose,
  organizationId,
}: SidebarRoleTestingDropdownProps) {
  return (
    <div className="rounded-lg border border-yellow-900 bg-yellow-950/30 p-3">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-yellow-400">Role Testing</span>
          <button
            onClick={onClose}
            className="rounded text-yellow-400 hover:text-yellow-300 focus:ring-2 focus:ring-yellow-400 focus:ring-yellow-500 focus:outline-none"
            aria-label="Close role testing dropdown"
          >
            <X className="h-3 w-3" />
          </button>
        </div>

        <select
          value={currentRole}
          onChange={e => {
            const option = ROLE_OPTIONS.find(candidate => candidate.value === e.target.value);
            if (option) onRoleChange(option.value);
          }}
          className="bg-background text-foreground w-full rounded-md border border-yellow-700 px-2 py-1 text-xs focus:ring-2 focus:ring-yellow-400 focus:outline-none"
        >
          {ROLE_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>

        <div className="flex items-center justify-between">
          <span className="text-xs text-yellow-500">Original: {originalRole}</span>
        </div>

        <Link
          href={`/admin/organizations/${organizationId}`}
          className="flex items-center gap-1 text-xs text-yellow-400 hover:text-yellow-300"
        >
          <Shield className="h-3 w-3" />
          Admin Dashboard
        </Link>

        <span className="text-muted-foreground text-xs">Kilo Admin-only feature</span>
      </div>
    </div>
  );
}
