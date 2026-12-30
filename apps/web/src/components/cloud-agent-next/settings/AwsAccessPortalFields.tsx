'use client';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { z } from 'zod';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { awsAccessPortalRoleName, awsAccessPortalStartUrl } from '@/lib/byoc/aws-access-portal';

export type AwsAccessPortal = { portalUrl: string; roleName: string };

const LEGACY_STORAGE_KEY = 'cloud-agent:aws-access-portal';
const EMPTY: AwsAccessPortal = { portalUrl: '', roleName: '' };
const storedSchema = z.object({ portalUrl: z.string().max(2048), roleName: z.string().max(128) });

export function getAwsAccessPortalStorageKey(
  currentUserId?: string,
  organizationId?: string
): string | null {
  if (!currentUserId?.trim()) return null;
  const scope = organizationId ? `org:${encodeURIComponent(organizationId)}` : 'personal';
  return `${LEGACY_STORAGE_KEY}:${encodeURIComponent(currentUserId)}:${scope}`;
}

function readStoredValue(key: string): AwsAccessPortal {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return EMPTY;
    const parsed = storedSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : EMPTY;
  } catch {
    return EMPTY;
  }
}

/** The portal and role stay in this browser. Kilo does not need them, so it never stores them. */
export function useAwsAccessPortal({
  currentUserId,
  organizationId,
}: {
  currentUserId?: string;
  organizationId?: string;
} = {}): [AwsAccessPortal, Dispatch<SetStateAction<AwsAccessPortal>>] {
  const storageKey = getAwsAccessPortalStorageKey(currentUserId, organizationId);
  const scopeKey = JSON.stringify([currentUserId ?? null, organizationId ?? null]);
  const [state, setState] = useState<{ key: string; value: AwsAccessPortal }>(() => ({
    key: scopeKey,
    value: EMPTY,
  }));
  const value = state.key === scopeKey ? state.value : EMPTY;
  const valueRef = useRef(value);
  valueRef.current = value;

  const setValue = useCallback<Dispatch<SetStateAction<AwsAccessPortal>>>(
    next => {
      const previous = valueRef.current;
      const resolved =
        typeof next === 'function'
          ? (next as (value: AwsAccessPortal) => AwsAccessPortal)(previous)
          : next;
      valueRef.current = resolved;
      setState({ key: scopeKey, value: resolved });
      if (typeof window === 'undefined' || !storageKey) return;
      try {
        window.localStorage.setItem(storageKey, JSON.stringify(resolved));
        if (typeof StorageEvent === 'function') {
          window.dispatchEvent(new StorageEvent('local-storage', { key: storageKey }));
        }
      } catch (error) {
        console.warn(`Error setting localStorage key “${storageKey}”:`, error);
      }
    },
    [scopeKey, storageKey]
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch (error) {
      console.warn(`Error removing localStorage key “${LEGACY_STORAGE_KEY}”:`, error);
    }
    if (!storageKey) {
      valueRef.current = EMPTY;
      setState({ key: scopeKey, value: EMPTY });
      return;
    }
    const applyStoredValue = () => {
      const stored = readStoredValue(storageKey);
      valueRef.current = stored;
      setState({ key: scopeKey, value: stored });
    };
    applyStoredValue();
    const handleStorageChange = (event: StorageEvent) => {
      if (event.key && event.key !== storageKey) return;
      applyStoredValue();
    };
    window.addEventListener('storage', handleStorageChange);
    window.addEventListener('local-storage', handleStorageChange as EventListener);
    return () => {
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener('local-storage', handleStorageChange as EventListener);
    };
  }, [scopeKey, storageKey]);

  return [value, setValue];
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
