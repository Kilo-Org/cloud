'use client';
import { useId } from 'react';
import { z } from 'zod';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { awsAccessPortalRoleName, awsAccessPortalStartUrl } from '@/lib/byoc/aws-access-portal';

export type AwsAccessPortal = { portalUrl: string; roleName: string };

const STORAGE_KEY = 'cloud-agent:aws-access-portal';
const EMPTY: AwsAccessPortal = { portalUrl: '', roleName: '' };
const storedSchema = z.object({ portalUrl: z.string().max(2048), roleName: z.string().max(128) });
const STORAGE_OPTIONS = {
  initializeWithValue: false,
  deserializer: (raw: string): AwsAccessPortal => {
    try {
      return storedSchema.parse(JSON.parse(raw));
    } catch {
      return EMPTY;
    }
  },
};

/** The portal and role stay in this browser. Kilo does not need them, so it never stores them. */
export function useAwsAccessPortal() {
  return useLocalStorage<AwsAccessPortal>(STORAGE_KEY, EMPTY, STORAGE_OPTIONS);
}

export function AwsAccessPortalFields({
  portal,
  onChange,
  disabled,
  showRequiredErrors = false,
}: {
  portal: AwsAccessPortal;
  onChange: (portal: AwsAccessPortal) => void;
  disabled: boolean;
  /** Portal sign-in cannot continue without both values, so an empty field also shows an error. */
  showRequiredErrors?: boolean;
}) {
  const id = useId();
  const portalValid = awsAccessPortalStartUrl(portal.portalUrl) !== null;
  const roleValid = awsAccessPortalRoleName(portal.roleName) !== null;
  const portalError =
    portalValid || !(portal.portalUrl.trim() || showRequiredErrors)
      ? null
      : 'Enter the portal URL, such as https://d-1234567890.awsapps.com/start.';
  const roleError =
    roleValid || !(portal.roleName.trim() || showRequiredErrors)
      ? null
      : 'Enter the role name your access portal shows, such as AdministratorAccess.';
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor={`${id}-portal`} className="justify-between">
          Access portal URL
          <span className="text-muted-foreground text-xs font-normal">Browser-only</span>
        </Label>
        <Input
          id={`${id}-portal`}
          className="min-h-11 font-mono sm:min-h-9"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          maxLength={2048}
          value={portal.portalUrl}
          onChange={event => onChange({ ...portal, portalUrl: event.target.value })}
          placeholder="https://d-1234567890.awsapps.com/start"
          disabled={disabled}
          aria-invalid={Boolean(portalError)}
          aria-describedby={portalError ? `${id}-portal-error` : undefined}
        />
        {portalError && (
          <p id={`${id}-portal-error`} className="text-destructive text-sm">
            {portalError}
          </p>
        )}
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor={`${id}-role`}>Your portal role name</Label>
        <Input
          id={`${id}-role`}
          className="min-h-11 font-mono sm:min-h-9"
          autoComplete="off"
          spellCheck={false}
          maxLength={128}
          value={portal.roleName}
          onChange={event => onChange({ ...portal, roleName: event.target.value })}
          placeholder="AdministratorAccess"
          disabled={disabled}
          aria-invalid={Boolean(roleError)}
          aria-describedby={roleError ? `${id}-role-error` : undefined}
        />
        {roleError && (
          <p id={`${id}-role-error`} className="text-destructive text-sm">
            {roleError}
          </p>
        )}
      </div>
    </div>
  );
}
