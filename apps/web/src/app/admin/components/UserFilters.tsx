'use client';

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { UserSearchInput } from './UserSearchInput';
import type {
  AutoTopUpFilter,
  BlockedStatusFilter,
  HasValidationFilter,
  OrgMembershipFilter,
  PaymentStatusFilter,
} from '@/types/admin';
import {
  autoTopUpFilterValues,
  blockedStatusFilterValues,
  hasValidationFilterValues,
  orgMembershipFilterValues,
  parseAutoTopUpFilter,
  parseBlockedStatusFilter,
  parseHasValidationFilter,
  parseOrgMembershipFilter,
  parsePaymentStatusFilter,
  paymentStatusFilterValues,
} from '@/types/admin';

const hasValidationLabels: Record<HasValidationFilter, string> = {
  all: 'All',
  true: 'Has Validation',
  false: 'No Validation',
};

const blockedStatusLabels: Record<BlockedStatusFilter, string> = {
  all: 'All',
  blocked: 'Blocked',
  not_blocked: 'Not Blocked',
};

const orgMembershipLabels: Record<OrgMembershipFilter, string> = {
  all: 'All',
  in_org: 'In Organization',
  not_in_org: 'Not in Organization',
};

const paymentStatusLabels: Record<PaymentStatusFilter, string> = {
  all: 'All',
  paid: 'Has Paid',
  never_paid: 'Never Paid',
};

const autoTopUpLabels: Record<AutoTopUpFilter, string> = {
  all: 'All',
  enabled: 'Enabled',
  disabled: 'Disabled',
};

interface UserFiltersProps {
  search: string;
  onSearchChange: (searchTerm: string) => void;
  hasValidationStytch: HasValidationFilter;
  hasValidationNovelCard: HasValidationFilter;
  onHasValidationStytchChange: (value: HasValidationFilter) => void;
  onHasValidationNovelCardChange: (value: HasValidationFilter) => void;
  blockedStatus: BlockedStatusFilter;
  onBlockedStatusChange: (value: BlockedStatusFilter) => void;
  orgMembership: OrgMembershipFilter;
  onOrgMembershipChange: (value: OrgMembershipFilter) => void;
  paymentStatus: PaymentStatusFilter;
  onPaymentStatusChange: (value: PaymentStatusFilter) => void;
  autoTopUp: AutoTopUpFilter;
  onAutoTopUpChange: (value: AutoTopUpFilter) => void;
  notesSearch: string;
  onNotesSearchChange: (searchTerm: string) => void;
  isLoading: boolean;
}

export function UserFilters({
  search,
  onSearchChange,
  hasValidationStytch,
  hasValidationNovelCard,
  onHasValidationStytchChange,
  onHasValidationNovelCardChange,
  blockedStatus,
  onBlockedStatusChange,
  orgMembership,
  onOrgMembershipChange,
  paymentStatus,
  onPaymentStatusChange,
  autoTopUp,
  onAutoTopUpChange,
  notesSearch,
  onNotesSearchChange,
  isLoading,
}: UserFiltersProps) {
  return (
    <div className="flex flex-wrap items-end gap-4">
      {/* Main Search - Leftmost */}
      <div className="space-y-2">
        <Label className="text-sm font-medium">Search Users</Label>
        <div className="w-80">
          <UserSearchInput
            value={search}
            onChange={onSearchChange}
            isLoading={isLoading}
            placeholder="by email/name/ID/referral-code/safety-id..."
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label className="text-sm font-medium">Notes & Blocked Reason</Label>
        <div className="w-60">
          <UserSearchInput
            value={notesSearch}
            onChange={onNotesSearchChange}
            isLoading={isLoading}
            placeholder="substring search..."
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="stytch-filter" className="text-sm font-medium">
          Stytch Validation
        </Label>
        <Select
          value={hasValidationStytch}
          onValueChange={value => onHasValidationStytchChange(parseHasValidationFilter(value))}
        >
          <SelectTrigger id="stytch-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {hasValidationFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {hasValidationLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="blocked-status-filter" className="text-sm font-medium">
          Blocked Status
        </Label>
        <Select
          value={blockedStatus}
          onValueChange={value => onBlockedStatusChange(parseBlockedStatusFilter(value))}
        >
          <SelectTrigger id="blocked-status-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {blockedStatusFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {blockedStatusLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="org-membership-filter" className="text-sm font-medium">
          Organization
        </Label>
        <Select
          value={orgMembership}
          onValueChange={value => onOrgMembershipChange(parseOrgMembershipFilter(value))}
        >
          <SelectTrigger id="org-membership-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {orgMembershipFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {orgMembershipLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="payment-status-filter" className="text-sm font-medium">
          Payment Status
        </Label>
        <Select
          value={paymentStatus}
          onValueChange={value => onPaymentStatusChange(parsePaymentStatusFilter(value))}
        >
          <SelectTrigger id="payment-status-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {paymentStatusFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {paymentStatusLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="auto-top-up-filter" className="text-sm font-medium">
          Auto Top-Up
        </Label>
        <Select
          value={autoTopUp}
          onValueChange={value => onAutoTopUpChange(parseAutoTopUpFilter(value))}
        >
          <SelectTrigger id="auto-top-up-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {autoTopUpFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {autoTopUpLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-2">
        <Label htmlFor="novel-card-filter" className="text-sm font-medium">
          Novel Card Validation
        </Label>
        <Select
          value={hasValidationNovelCard}
          onValueChange={value => onHasValidationNovelCardChange(parseHasValidationFilter(value))}
        >
          <SelectTrigger id="novel-card-filter" className="w-40">
            <SelectValue placeholder="All" />
          </SelectTrigger>
          <SelectContent>
            {hasValidationFilterValues.map(value => (
              <SelectItem key={value} value={value}>
                {hasValidationLabels[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
