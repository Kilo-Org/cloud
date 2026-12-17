'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useMutation } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  validateEditableDisplayName,
} from '@/lib/user/profile-image-url';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import Link from 'next/link';

type EditProfileDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  displayName?: string | null;
  linkedinUrl: string | null;
  githubUrl: string | null;
  githubLinkedViaOAuth: boolean;
};

const URL_ERROR_MESSAGE = 'URL must start with http:// or https://';

function isValidHttpUrlOrEmpty(value: string): boolean {
  if (value.trim() === '') return true;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol);
  } catch {
    return false;
  }
}

export function EditProfileDialog({
  open,
  onOpenChange,
  displayName,
  linkedinUrl,
  githubUrl,
  githubLinkedViaOAuth,
}: EditProfileDialogProps) {
  const router = useRouter();
  const trpc = useTRPC();

  const [displayNameValue, setDisplayNameValue] = useState(displayName ?? '');
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [linkedinValue, setLinkedinValue] = useState(linkedinUrl ?? '');
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubValue, setGithubValue] = useState(githubUrl ?? '');
  const [githubError, setGithubError] = useState<string | null>(null);

  // Reset form state when dialog opens
  useEffect(() => {
    if (open) {
      setDisplayNameValue(displayName ?? '');
      setDisplayNameError(null);
      setLinkedinValue(linkedinUrl ?? '');
      setLinkedinError(null);
      if (!githubLinkedViaOAuth) {
        setGithubValue(githubUrl ?? '');
        setGithubError(null);
      }
    }
  }, [open, displayName, linkedinUrl, githubUrl, githubLinkedViaOAuth]);

  const updateProfileMutation = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: () => {
        onOpenChange(false);
        router.refresh();
      },
    })
  );

  function handleSave() {
    const initialDisplayName = (displayName ?? '').trim();
    const displayNameChanged = displayNameValue.trim() !== initialDisplayName;
    const trimmedLinkedin = linkedinValue.trim();
    const trimmedGithub = githubValue.trim();

    let hasError = false;
    let validatedDisplayName: string | undefined;

    if (displayNameChanged) {
      const displayNameResult = validateEditableDisplayName(displayNameValue);
      if (!displayNameResult.ok) {
        setDisplayNameError(displayNameResult.error);
        hasError = true;
      } else {
        setDisplayNameError(null);
        validatedDisplayName = displayNameResult.value;
      }
    } else {
      setDisplayNameError(null);
    }

    if (trimmedLinkedin !== '' && !isValidHttpUrlOrEmpty(trimmedLinkedin)) {
      setLinkedinError(URL_ERROR_MESSAGE);
      hasError = true;
    } else {
      setLinkedinError(null);
    }

    if (!githubLinkedViaOAuth) {
      if (trimmedGithub !== '' && !isValidHttpUrlOrEmpty(trimmedGithub)) {
        setGithubError(URL_ERROR_MESSAGE);
        hasError = true;
      } else {
        setGithubError(null);
      }
    }

    if (hasError) {
      return;
    }

    updateProfileMutation.mutate({
      ...(validatedDisplayName !== undefined ? { display_name: validatedDisplayName } : {}),
      linkedin_url: trimmedLinkedin === '' ? null : trimmedLinkedin,
      github_url: githubLinkedViaOAuth ? undefined : trimmedGithub === '' ? null : trimmedGithub,
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit Profile</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="display-name">Display Name</Label>
            <Input
              id="display-name"
              placeholder="Ada Lovelace"
              maxLength={MAX_SELF_SERVE_DISPLAY_NAME_LENGTH}
              value={displayNameValue}
              onChange={e => {
                setDisplayNameValue(e.target.value);
                setDisplayNameError(null);
              }}
              aria-invalid={displayNameError !== null}
              aria-describedby={displayNameError ? 'display-name-error' : undefined}
            />
            <p
              id="display-name-error"
              role={displayNameError ? 'alert' : undefined}
              className="text-destructive text-sm"
            >
              {displayNameError}
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="linkedin-url">LinkedIn Profile URL</Label>
            <Input
              id="linkedin-url"
              placeholder="https://linkedin.com/in/yourprofile"
              value={linkedinValue}
              onChange={e => {
                setLinkedinValue(e.target.value);
                setLinkedinError(null);
              }}
              aria-invalid={linkedinError !== null}
              aria-describedby={linkedinError ? 'linkedin-url-error' : undefined}
            />
            <p
              id="linkedin-url-error"
              role={linkedinError ? 'alert' : undefined}
              className="text-destructive text-sm"
            >
              {linkedinError}
            </p>
          </div>
          <div className="space-y-2">
            {githubLinkedViaOAuth ? (
              <p className="text-muted-foreground text-sm">
                Linked via GitHub.{' '}
                <Link href="/connected-accounts" className="text-primary hover:underline">
                  Change in Connected Accounts
                </Link>
              </p>
            ) : (
              <>
                <Label htmlFor="github-url">GitHub Profile URL</Label>
                <Input
                  id="github-url"
                  placeholder="https://github.com/yourusername"
                  value={githubValue}
                  onChange={e => {
                    setGithubValue(e.target.value);
                    setGithubError(null);
                  }}
                  aria-invalid={githubError !== null}
                  aria-describedby={githubError ? 'github-url-error' : undefined}
                />
                <p
                  id="github-url-error"
                  role={githubError ? 'alert' : undefined}
                  className="text-destructive text-sm"
                >
                  {githubError}
                </p>
              </>
            )}
          </div>
          {updateProfileMutation.error && (
            <p role="alert" className="text-destructive text-sm">
              Failed to save profile. Please try again.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={updateProfileMutation.isPending}
          >
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={updateProfileMutation.isPending}>
            {updateProfileMutation.isPending ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
