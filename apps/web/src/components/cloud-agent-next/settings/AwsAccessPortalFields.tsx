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
}: {
  portal: AwsAccessPortal;
  onChange: (portal: AwsAccessPortal) => void;
  disabled: boolean;
}) {
  const id = useId();
  const portalError =
    portal.portalUrl.trim() && !awsAccessPortalStartUrl(portal.portalUrl)
      ? 'Enter the portal URL, such as https://d-1234567890.awsapps.com/start.'
      : null;
  const roleError =
    portal.roleName.trim() && !awsAccessPortalRoleName(portal.roleName)
      ? 'Enter the role name as your access portal shows it.'
      : null;
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor={`${id}-portal`}>Access portal URL (optional)</Label>
        <Input
          id={`${id}-portal`}
          className="min-h-11 sm:min-h-9"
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
        <Label htmlFor={`${id}-role`}>Role name</Label>
        <Input
          id={`${id}-role`}
          className="min-h-11 sm:min-h-9"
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
