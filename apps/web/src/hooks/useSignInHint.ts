import { useCallback } from 'react';
import { safeLocalStorage } from '@/lib/localStorage';
import { emailSchema } from '@/lib/schemas/email';
import { type AuthMethod } from '@/lib/auth/provider-metadata';

const LOCAL_STORAGE_KEY = 'signin_hint';

export interface SignInHint {
  lastEmail?: string; // Optional - may not be known if user clicked OAuth directly
  lastAuthMethod: AuthMethod;
  orgId?: string; // For SSO users - WorkOS organization ID
  lastLogin: string; // ISO timestamp
}

/**
 * Hook to manage sign-in hint storage in localStorage.
 * Stores the user's last email, auth method, and optional org ID for faster returning user experience.
 */
export function useSignInHint(): {
  saveHint: (hint: Partial<SignInHint>) => void;
} {
  const saveHint = useCallback((partialHint: Partial<SignInHint>) => {
    // Validate email if provided
    if (partialHint.lastEmail) {
      const emailValid = emailSchema.safeParse({ email: partialHint.lastEmail }).success;
      if (!emailValid) {
        console.warn('[useSignInHint] Attempted to save invalid email, skipping');
        return;
      }
    }

    // Get existing hint from localStorage to merge with
    const storedHint = safeLocalStorage.getItem(LOCAL_STORAGE_KEY);
    let existingHint: Partial<SignInHint> = {};

    if (storedHint) {
      try {
        existingHint = JSON.parse(storedHint);
      } catch {
        // Invalid JSON, start fresh
      }
    }

    // Merge with existing hint and ensure required fields have defaults
    const mergedHint: SignInHint = {
      lastAuthMethod: partialHint.lastAuthMethod || existingHint.lastAuthMethod || 'google',
      ...existingHint, // preserve existing fields
      ...partialHint, // override with new values
      lastLogin: new Date().toISOString(), // always update timestamp
    };

    try {
      safeLocalStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(mergedHint));
    } catch (error) {
      console.warn('[useSignInHint] Failed to save hint to localStorage', error);
    }
  }, []);

  return { saveHint };
}
