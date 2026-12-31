'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Trash2, Upload } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import {
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  validateEditableDisplayName,
} from '@/lib/user/profile-image-url';
import { getInitialsFromName } from '@/lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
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
import { ALLOWED_AVATAR_CONTENT_TYPES } from '@/lib/user/avatar-constraints';
import { cropAndEncodeAvatar } from './avatar-crop';

export type ProfileUpdatedFields = {
  display_name?: string;
  linkedin_url?: string | null;
  github_url?: string | null;
  image_url?: string | null;
};

type EditProfileDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  displayName?: string | null;
  email?: string | null;
  imageUrl?: string | null;
  hasCustomAvatar?: boolean;
  linkedinUrl: string | null;
  githubUrl: string | null;
  githubLinkedViaOAuth: boolean;
  onProfileUpdated?: (fields: ProfileUpdatedFields) => void;
};

const URL_ERROR_MESSAGE = 'URL must start with http:// or https://';

function normalizeImageUrl(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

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
  email,
  imageUrl,
  hasCustomAvatar = false,
  linkedinUrl,
  githubUrl,
  githubLinkedViaOAuth,
  onProfileUpdated,
}: EditProfileDialogProps) {
  const trpc = useTRPC();
  const normalizedImageUrl = normalizeImageUrl(imageUrl);
  const openerRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const prevImageUrlRef = useRef<string | null>(normalizedImageUrl);
  const isMountedRef = useRef(true);

  const [avatarUrl, setAvatarUrl] = useState<string | null>(() => normalizedImageUrl);
  const [avatarRemoved, setAvatarRemoved] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [isEncodingAvatar, setIsEncodingAvatar] = useState(false);

  const [displayNameValue, setDisplayNameValue] = useState(displayName ?? '');
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [linkedinValue, setLinkedinValue] = useState(linkedinUrl ?? '');
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubValue, setGithubValue] = useState(githubUrl ?? '');
  const [githubError, setGithubError] = useState<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset form state only on closed -> open transitions so prop updates while
  // the dialog is open do not wipe unsaved edits in the form.
  useEffect(() => {
    const opened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opened) return;

    setAvatarUrl(normalizedImageUrl);
    setAvatarRemoved(false);
    setAvatarError(null);
    setDisplayNameValue(displayName ?? '');
    setDisplayNameError(null);
    setLinkedinValue(linkedinUrl ?? '');
    setLinkedinError(null);
    if (!githubLinkedViaOAuth) {
      setGithubValue(githubUrl ?? '');
      setGithubError(null);
    }
  }, [open, normalizedImageUrl, displayName, linkedinUrl, githubUrl, githubLinkedViaOAuth]);

  const updateProfileMutation = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: data => {
        onOpenChange(false);
        onProfileUpdated?.({
          display_name: data.display_name,
          linkedin_url: data.linkedin_url,
          github_url: data.github_url,
        });
      },
    })
  );

  const uploadAvatarMutation = useMutation(
    trpc.user.uploadAvatar.mutationOptions({
      onSuccess: data => {
        setAvatarUrl(data.image_url);
        setAvatarRemoved(false);
        setAvatarError(null);
        onProfileUpdated?.({ image_url: data.image_url });
      },
      onError: error => {
        setAvatarError(
          error instanceof Error && error.message
            ? error.message
            : 'Failed to upload photo. Please try again.'
        );
      },
    })
  );

  const removeAvatarMutation = useMutation(
    trpc.user.removeAvatar.mutationOptions({
      onSuccess: data => {
        setAvatarUrl(null);
        setAvatarRemoved(true);
        setAvatarError(null);
        onProfileUpdated?.({ image_url: data.image_url });
      },
      onError: () => {
        setAvatarError('Failed to remove photo. Please try again.');
      },
    })
  );

  const isUploadingAvatar = isEncodingAvatar || uploadAvatarMutation.isPending;
  const isRemovingAvatar = removeAvatarMutation.isPending;
  const isAvatarBusy = isUploadingAvatar || isRemovingAvatar;
  const canRemoveAvatar = Boolean(avatarUrl) || (hasCustomAvatar && !avatarRemoved);

  useEffect(() => {
    if (normalizedImageUrl === prevImageUrlRef.current) return;
    prevImageUrlRef.current = normalizedImageUrl;
    if (isAvatarBusy) return;
    setAvatarUrl(normalizedImageUrl);
    setAvatarRemoved(false);
  }, [normalizedImageUrl, isAvatarBusy]);

  async function handleAvatarFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setAvatarError(null);
    setIsEncodingAvatar(true);
    try {
      const dataBase64 = await cropAndEncodeAvatar(file);
      if (!isMountedRef.current) return;
      uploadAvatarMutation.mutate({ data_base64: dataBase64 });
    } catch (error) {
      if (!isMountedRef.current) return;
      setAvatarError(
        error instanceof Error && error.message
          ? error.message
          : 'Could not process the selected image.'
      );
    } finally {
      if (isMountedRef.current) {
        setIsEncodingAvatar(false);
      }
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen && (isAvatarBusy || updateProfileMutation.isPending)) {
      return;
    }
    onOpenChange(nextOpen);
  }

  function handleRemoveAvatar() {
    setAvatarError(null);
    removeAvatarMutation.mutate();
  }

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

  const avatarFallbackLabel = getInitialsFromName(displayNameValue || displayName || email || '');

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        onOpenAutoFocus={() => {
          if (document.activeElement instanceof HTMLElement) {
            openerRef.current = document.activeElement;
          }
        }}
        onCloseAutoFocus={event => {
          const opener = openerRef.current;
          openerRef.current = null;
          if (!opener?.isConnected || opener === document.body) return;
          event.preventDefault();
          opener.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Edit Profile</DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-2">
          <div className="space-y-2">
            <Label htmlFor="profile-avatar-input">Profile Photo</Label>
            <div className="flex items-center gap-4">
              <Avatar className="h-14 w-14 shrink-0">
                {avatarUrl ? (
                  <AvatarImage src={avatarUrl} alt={displayNameValue || displayName || 'Profile'} />
                ) : null}
                <AvatarFallback className="text-xl">{avatarFallbackLabel}</AvatarFallback>
              </Avatar>
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    ref={fileInputRef}
                    id="profile-avatar-input"
                    type="file"
                    accept={ALLOWED_AVATAR_CONTENT_TYPES.join(',')}
                    className="sr-only"
                    tabIndex={-1}
                    aria-hidden="true"
                    disabled={isAvatarBusy || updateProfileMutation.isPending}
                    onChange={handleAvatarFileChange}
                    aria-invalid={avatarError !== null}
                    aria-describedby={avatarError ? 'profile-avatar-error' : undefined}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isAvatarBusy || updateProfileMutation.isPending}
                    aria-describedby={avatarError ? 'profile-avatar-error' : undefined}
                  >
                    <Upload className="size-4" />
                    {isUploadingAvatar ? 'Uploading...' : 'Upload photo'}
                  </Button>
                  {canRemoveAvatar ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleRemoveAvatar}
                      disabled={isAvatarBusy || updateProfileMutation.isPending}
                    >
                      <Trash2 className="size-4" />
                      {isRemovingAvatar ? 'Removing...' : 'Remove'}
                    </Button>
                  ) : null}
                </div>
                <p className="text-muted-foreground text-xs">
                  PNG, JPEG, or WebP. Center-cropped to square.
                </p>
              </div>
            </div>
            <p
              id="profile-avatar-error"
              role={avatarError ? 'alert' : undefined}
              className="text-destructive text-sm"
            >
              {avatarError}
            </p>
          </div>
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
            disabled={updateProfileMutation.isPending || isAvatarBusy}
          >
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={updateProfileMutation.isPending || isAvatarBusy}>
            {updateProfileMutation.isPending ? 'Saving...' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
