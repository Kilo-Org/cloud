/* eslint-disable max-lines -- The edit profile screen keeps the link form, profile photo section, picker flow, and avatar action state machine together. */
import { useActionSheet } from '@expo/react-native-action-sheet';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Linking, View } from 'react-native';
import { toast } from 'sonner-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Camera, Trash2, UserRound } from '@/components/ui/icons';
import { Image } from '@/components/ui/image';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { waitForActionSheetDismissal } from '@/lib/action-sheet-dismissal';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { IMAGE_PICKER_OPTIONS, launchImagePicker } from '@/lib/agent-attachments/image-picker';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { kiloApiOrigin } from '@/lib/auth/uts-api';
import { isCurrentMutationEpoch } from '@/lib/hooks/mutation-auth-fence';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useThemedActionSheetOptions } from '@/lib/hooks/use-themed-action-sheet';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import {
  AvatarImageError,
  encodeAvatarImage,
  fetchProfileAvatar,
  normalizeAvatarUrl,
  PROFILE_AVATAR_QUERY_KEY,
  type ProfileAvatar,
} from '@/lib/profile-avatar';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

const PROFILE_EDIT_FIXTURE_AVATAR_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR42mOwqfjwnxLMMGrAqAGjBgwXAwAL1qMfrBw/ZwAAAABJRU5ErkJggg==';

type AvatarAction =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'picking' | 'uploading' | 'removing';
      readonly attempt: number;
      readonly epoch: number;
    };

type ProfilePhotoView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error' }
  | { readonly kind: 'ready'; readonly avatarUrl: string | null; readonly initials: string };

type ProfileUrlError = (value: string) => string | null;

/**
 * The rule `user.updateProfile` applies, checked before the round trip so a typo
 * is reported beside its field. An empty value is valid: it means "clear this
 * link", which is why an empty string is submitted as `null`.
 */
function createProfileUrlError(message: string): ProfileUrlError {
  return value => {
    const trimmed = value.trim();
    if (trimmed === '') {
      return null;
    }
    try {
      const url = new URL(trimmed);
      return url.protocol === 'http:' || url.protocol === 'https:' ? null : message;
    } catch {
      return message;
    }
  };
}

/** The submitted value of a URL field: absent when untouched, null when cleared. */
function submittedUrl(value: string, initial: string | null): string | null | undefined {
  const trimmed = value.trim();
  if (trimmed === (initial ?? '')) {
    return undefined;
  }
  return trimmed === '' ? null : trimmed;
}

type FieldsProps = {
  readonly linkedinUrl: string | null;
  readonly githubUrl: string | null;
  /** The screen's one exit: the save completing, or a Save that changed nothing. */
  readonly onDone: () => void;
};

/**
 * The form itself, mounted only once the saved links have arrived: the fields are
 * uncontrolled (a ref per field, `defaultValue` for the initial text), so they
 * cannot be filled in by a query that settles after their first render.
 *
 * The fields stay editable while a save is pending, and the Save button carries
 * the whole busy state. Disabling them repaints the Android text input as
 * `opacity-50`, and that attribute change makes Fabric publish a text state built
 * from `defaultValue` — the link last saved — so the field would show the old
 * link for the whole pending window and drop the typed one for good. Keeping the
 * fields live is also the rule the other saving forms follow (the new-session
 * prompt states it): the person can still read the link being sent, and a refused
 * save leaves it there to retry.
 */
function ProfileLinkForm({ linkedinUrl, githubUrl, onDone }: FieldsProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));

  const update = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: () => {
        // A completion can arrive after the reader left, and this form can still
        // be mounted then; releasing the lock keeps Save usable for a later edit.
        submitLockedRef.current = false;
        // The screen's read is cached for the default staleTime, so a quick return
        // would show the links as they were before this save.
        void queryClient.invalidateQueries({ queryKey: trpc.user.getProfileLinks.queryKey() });
        announcingToast.success(t('profile.editProfile.saved'));
        // Same rule as the header's Back: if the reader already left during the
        // save, this completion is dropped instead of popping the screen beneath.
        onDone();
      },
      // The server's message is the account of what it refused, so it is shown
      // as written rather than replaced with a generic failure. A refused save
      // releases the form so the typed link can be sent again.
      onError: error => {
        submitLockedRef.current = false;
        toast.error(error.message);
      },
    })
  );

  const onSubmit = () => {
    // One save at a time. `update.isPending` is read from the render that made
    // this closure, so a press dispatched before the pending render commits
    // still sees `false` and would reach `mutate` a second time; the ref is
    // shared across renders and is set before the request, so it closes that
    // window. `isPending` stays the settle-time half of the check: it holds
    // until the mutation actually settles, including the wait for it to start.
    if (update.isPending || submitLockedRef.current) {
      return;
    }
    const linkedin = submittedUrl(linkedinRef.current, linkedinUrl);
    const github = submittedUrl(githubRef.current, githubUrl);
    const nextLinkedinError = validateUrl(linkedinRef.current);
    const nextGithubError = validateUrl(githubRef.current);
    setLinkedinError(nextLinkedinError);
    setGithubError(nextGithubError);
    if (nextLinkedinError !== null || nextGithubError !== null) {
      return;
    }
    if (linkedin === undefined && github === undefined) {
      onDone();
      return;
    }
    submitLockedRef.current = true;
    update.mutate({
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
      <FormField
        label={t('profile.editProfile.linkedinLabel')}
        defaultValue={linkedinUrl ?? ''}
        placeholder="https://www.linkedin.com/in/…"
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        validate={validateUrl}
        error={linkedinError ?? undefined}
        onChangeText={value => {
          linkedinRef.current = value;
          setLinkedinError(null);
        }}
      />
      <FormField
        label={t('profile.editProfile.githubLabel')}
        defaultValue={githubUrl ?? ''}
        placeholder="https://github.com/…"
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        validate={validateUrl}
        error={githubError ?? undefined}
        onChangeText={value => {
          githubRef.current = value;
          setGithubError(null);
        }}
      />
      <Button
        className={STATE_ACTION_CLASS}
        onPress={onSubmit}
        loading={update.isPending}
        disabled={update.isPending}
      >
        <Text>{t('common.save')}</Text>
      </Button>
    </>
  );
}

type ProfilePhotoSectionProps = {
  readonly view: ProfilePhotoView;
  readonly action: AvatarAction;
  readonly error: string | null;
  readonly isFetching: boolean;
  readonly onRetry: () => void;
  readonly onChange: () => void;
  readonly onRemove: () => void;
};

function ProfilePhotoSection({
  view,
  action,
  error,
  isFetching,
  onRetry,
  onChange,
  onRemove,
}: ProfilePhotoSectionProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const busy = action.kind !== 'idle';
  const uploading = action.kind === 'picking' || action.kind === 'uploading';
  const removing = action.kind === 'removing';

  let content: ReactNode = null;
  if (view.kind === 'loading') {
    content = (
      <View testID="profile-photo-loading" className="flex-row items-center gap-4">
        <Skeleton className="h-14 w-14 rounded-full" />
        <View className="flex-1 gap-2">
          <Skeleton className="h-10 w-32 rounded-md" />
          <Skeleton className="h-3 w-48" />
        </View>
      </View>
    );
  } else if (view.kind === 'error') {
    content = (
      <View testID="profile-photo-error" className="flex-row items-center gap-4">
        <View className="h-14 w-14 items-center justify-center rounded-full bg-secondary-fill">
          <UserRound size={22} color={colors.secondaryForeground} />
        </View>
        <View className="flex-1 gap-2">
          <AccessibleStatus
            message={t('profile.editProfile.photoLoadFailed')}
            className="text-sm"
          />
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            loading={isFetching}
            disabled={isFetching}
            onPress={onRetry}
            testID="profile-photo-retry"
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      </View>
    );
  } else {
    const hasPhoto = view.avatarUrl !== null;
    const changeLabel = hasPhoto
      ? t('profile.editProfile.changePhoto')
      : t('profile.editProfile.addPhoto');
    content = (
      <>
        <View className="flex-row items-center gap-4">
          {view.avatarUrl ? (
            <Image
              testID="profile-photo-image"
              source={{ uri: view.avatarUrl }}
              className="h-14 w-14 rounded-full"
              transition={0}
              cachePolicy="memory"
              accessibilityIgnoresInvertColors
            />
          ) : (
            <View
              testID="profile-photo-fallback"
              className="h-14 w-14 items-center justify-center rounded-full bg-secondary-fill"
            >
              {view.initials ? (
                <Text className="text-lg font-semibold text-secondary-foreground">
                  {view.initials}
                </Text>
              ) : (
                <UserRound size={22} color={colors.secondaryForeground} />
              )}
            </View>
          )}
          <View className="flex-1 gap-2">
            <View className="flex-row flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                loading={uploading}
                disabled={busy}
                onPress={onChange}
                testID="profile-photo-change"
              >
                <Camera size={16} color={colors.foreground} />
                <Text>{uploading ? t('profile.editProfile.uploadingPhoto') : changeLabel}</Text>
              </Button>
              {hasPhoto ? (
                <Button
                  variant="ghost"
                  size="sm"
                  loading={removing}
                  disabled={busy}
                  onPress={onRemove}
                  testID="profile-photo-remove"
                >
                  <Trash2 size={16} color={colors.destructive} />
                  <Text>
                    {removing ? t('profile.editProfile.removingPhoto') : t('common.remove')}
                  </Text>
                </Button>
              ) : null}
            </View>
            <Text variant="caption">{t('profile.editProfile.photoHint')}</Text>
          </View>
        </View>
        {error === null ? null : <AccessibleStatus message={error} className="text-sm" />}
      </>
    );
  }

  return <Section label={t('profile.editProfile.photoLabel')}>{content}</Section>;
}

const LINK_FORM_SKELETON = (
  <>
    <View className="gap-1">
      <Skeleton className="h-3 w-24" />
      <Skeleton className="h-12 rounded-md" />
    </View>
    <View className="gap-1">
      <Skeleton className="h-3 w-24" />
      <Skeleton className="h-12 rounded-md" />
    </View>
    <Skeleton className="h-11 rounded-md" />
  </>
);

/**
 * The photo and public links on the account's profile. Four states: the saved
 * values load behind skeletons sized to the photo and two fields, a failed links
 * read keeps its retry, a failed photo read stays inline so the fields remain
 * usable, and the forms are the happy path. Avatar upload and removal update the
 * avatar query cache without remounting the link form, so unsaved link edits
 * survive.
 */
export function ProfileEditScreen({
  fixtureState,
}: Readonly<{ fixtureState?: 'happy' | 'empty' | 'loading' | 'error' }> = {}) {
  const { t } = useTranslation();
  // This route has one exit, whoever asks for it: the header's Back, the save's
  // completion, and a Save that changed nothing all leave through `popOnce`. The
  // route leaves once, and a press or completion that arrives while it is
  // already leaving is dropped — the reader's Back can still land on this
  // screen's header during the pop the completion started, and a second pop
  // would close Account settings beneath it.
  const popOnce = usePopOnce();
  const router = useRouter();
  const { showActionSheetWithOptions } = useActionSheet();
  const themedSheet = useThemedActionSheetOptions();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isFixture = fixtureState !== undefined;
  const links = useQuery({
    ...trpc.user.getProfileLinks.queryOptions(),
    enabled: !isFixture,
  });
  const profile = useQuery({
    queryKey: PROFILE_AVATAR_QUERY_KEY,
    queryFn: () => fetchProfileAvatar(),
    enabled: !isFixture,
  });
  const [avatarAction, setAvatarActionState] = useState<AvatarAction>({ kind: 'idle' });
  const avatarActionRef = useRef<AvatarAction>({ kind: 'idle' });
  const nextAvatarAttemptRef = useRef(0);
  const mountedRef = useRef(true);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      avatarActionRef.current = { kind: 'idle' };
    };
  }, []);

  // A relaunch, or a cold link, can render this route with nothing beneath it;
  // the header's Back then has no history to pop and lands on the Profile tab
  // root instead of unwinding the stack.
  const leaveScreen = useCallback(() => {
    if (router.canGoBack()) {
      popOnce();
      return;
    }
    router.dismissTo(PROFILE_TAB_HREF);
  }, [popOnce, router]);

  function setActiveAvatarAction(next: AvatarAction): void {
    avatarActionRef.current = next;
    if (mountedRef.current) {
      setAvatarActionState(next);
    }
  }

  function beginAvatarAction(
    kind: 'picking' | 'uploading' | 'removing'
  ): Extract<AvatarAction, { readonly attempt: number }> | null {
    if (avatarActionRef.current.kind !== 'idle' || !mountedRef.current) {
      return null;
    }
    const epoch = currentAuthEpoch();
    if (!isCurrentMutationEpoch(epoch)) {
      return null;
    }
    nextAvatarAttemptRef.current += 1;
    const next = { kind, attempt: nextAvatarAttemptRef.current, epoch };
    setActiveAvatarAction(next);
    return next;
  }

  function ownsAvatarAction(
    action: Extract<AvatarAction, { readonly attempt: number }>,
    kind?: AvatarAction['kind']
  ): boolean {
    const current = avatarActionRef.current;
    return (
      current.kind !== 'idle' &&
      current.attempt === action.attempt &&
      (kind === undefined || current.kind === kind)
    );
  }

  function settleAvatarAction(attempt: number): void {
    const current = avatarActionRef.current;
    if (current.kind === 'idle' || current.attempt !== attempt) {
      return;
    }
    avatarActionRef.current = { kind: 'idle' };
    if (mountedRef.current) {
      setAvatarActionState({ kind: 'idle' });
    }
  }

  function takeCompletedAction(
    kind: 'uploading' | 'removing'
  ): Extract<AvatarAction, { readonly attempt: number }> | null {
    const current = avatarActionRef.current;
    if (current.kind !== kind) {
      return null;
    }
    settleAvatarAction(current.attempt);
    return current;
  }

  const uploadAvatar = useMutation(
    trpc.user.uploadAvatar.mutationOptions({
      onSuccess: data => {
        const operation = takeCompletedAction('uploading');
        if (operation === null || !mountedRef.current || !isCurrentMutationEpoch(operation.epoch)) {
          return;
        }
        setAvatarError(null);
        const avatarUrl = normalizeAvatarUrl(data.image_url, kiloApiOrigin());
        queryClient.setQueryData<ProfileAvatar>(PROFILE_AVATAR_QUERY_KEY, previous =>
          previous === undefined ? previous : { ...previous, avatarUrl }
        );
        void queryClient.invalidateQueries({ queryKey: PROFILE_AVATAR_QUERY_KEY });
      },
      onError: error => {
        const operation = takeCompletedAction('uploading');
        if (operation === null || !mountedRef.current || !isCurrentMutationEpoch(operation.epoch)) {
          return;
        }
        toast.error(error.message);
      },
    })
  );

  const removeAvatar = useMutation(
    trpc.user.removeAvatar.mutationOptions({
      onSuccess: () => {
        const operation = takeCompletedAction('removing');
        if (operation === null || !mountedRef.current || !isCurrentMutationEpoch(operation.epoch)) {
          return;
        }
        setAvatarError(null);
        queryClient.setQueryData<ProfileAvatar>(PROFILE_AVATAR_QUERY_KEY, previous =>
          previous === undefined ? previous : { ...previous, avatarUrl: null }
        );
        void queryClient.invalidateQueries({ queryKey: PROFILE_AVATAR_QUERY_KEY });
      },
      onError: error => {
        const operation = takeCompletedAction('removing');
        if (operation === null || !mountedRef.current || !isCurrentMutationEpoch(operation.epoch)) {
          return;
        }
        toast.error(error.message);
      },
    })
  );

  function showCameraPermissionAlert(): void {
    Alert.alert(
      t('common.cameraAccessDisabled'),
      t('chat.attachmentPicker.cameraAccessMessage'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('common.openSettings'), onPress: () => void Linking.openSettings() },
      ],
      { cancelable: true }
    );
  }

  async function runAvatarSource(source: 'camera' | 'library'): Promise<void> {
    const operation = beginAvatarAction('picking');
    if (operation === null) {
      return;
    }
    try {
      await waitForActionSheetDismissal();
      if (!ownsAvatarAction(operation) || !isCurrentMutationEpoch(operation.epoch)) {
        settleAvatarAction(operation.attempt);
        return;
      }
      let assets: ImagePicker.ImagePickerAsset[] = [];
      if (source === 'camera') {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!ownsAvatarAction(operation) || !isCurrentMutationEpoch(operation.epoch)) {
          settleAvatarAction(operation.attempt);
          return;
        }
        if (!permission.granted) {
          settleAvatarAction(operation.attempt);
          showCameraPermissionAlert();
          return;
        }
        assets = await launchImagePicker(ImagePicker.launchCameraAsync(IMAGE_PICKER_OPTIONS));
      } else {
        assets = await launchImagePicker(ImagePicker.launchImageLibraryAsync(IMAGE_PICKER_OPTIONS));
      }
      if (!ownsAvatarAction(operation) || !isCurrentMutationEpoch(operation.epoch)) {
        settleAvatarAction(operation.attempt);
        return;
      }
      const asset = assets[0];
      if (asset === undefined) {
        settleAvatarAction(operation.attempt);
        return;
      }
      setAvatarError(null);
      const dataBase64 = await encodeAvatarImage(asset.uri);
      if (!ownsAvatarAction(operation) || !isCurrentMutationEpoch(operation.epoch)) {
        settleAvatarAction(operation.attempt);
        return;
      }
      avatarActionRef.current = { ...operation, kind: 'uploading' };
      if (mountedRef.current) {
        setAvatarActionState(avatarActionRef.current);
      }
      uploadAvatar.mutate({ data_base64: dataBase64 });
    } catch (error) {
      if (
        ownsAvatarAction(operation) &&
        mountedRef.current &&
        isCurrentMutationEpoch(operation.epoch)
      ) {
        let message = t('profile.editProfile.photoProcessingFailed');
        if (error instanceof AvatarImageError && error.reason === 'too-large') {
          message = t('profile.editProfile.photoTooLarge');
        } else if (error instanceof AvatarImageError && error.reason === 'too-small') {
          message = t('profile.editProfile.photoTooSmall');
        }
        setAvatarError(message);
      }
      settleAvatarAction(operation.attempt);
    }
  }

  function choosePhotoSource(): void {
    if (avatarActionRef.current.kind !== 'idle' || !isCurrentMutationEpoch(currentAuthEpoch())) {
      return;
    }
    const options = [
      t('agentChat.attachmentPicker.camera'),
      t('agentChat.attachmentPicker.photoLibrary'),
      t('common.cancel'),
    ];
    showActionSheetWithOptions(
      {
        ...themedSheet,
        title: t('profile.editProfile.photoLabel'),
        options,
        cancelButtonIndex: options.length - 1,
      },
      index => {
        if (index === 0) {
          void runAvatarSource('camera');
        } else if (index === 1) {
          void runAvatarSource('library');
        }
      }
    );
  }

  function requestRemoveAvatar(): void {
    if (avatarActionRef.current.kind !== 'idle') {
      return;
    }
    confirm({
      title: t('profile.editProfile.removePhotoTitle'),
      message: t('profile.editProfile.removePhotoMessage'),
      confirmLabel: t('common.remove'),
      onConfirm: () => {
        const operation = beginAvatarAction('removing');
        if (operation === null) {
          return;
        }
        setAvatarError(null);
        removeAvatar.mutate();
      },
    });
  }

  let photoView: ProfilePhotoView = { kind: 'loading' };
  if (fixtureState === 'loading') {
    photoView = { kind: 'loading' };
  } else if (fixtureState === 'error') {
    photoView = { kind: 'error' };
  } else if (fixtureState === 'empty') {
    photoView = { kind: 'ready', avatarUrl: null, initials: 'AL' };
  } else if (fixtureState === 'happy') {
    photoView = {
      kind: 'ready',
      avatarUrl: PROFILE_EDIT_FIXTURE_AVATAR_URL,
      initials: 'AL',
    };
  } else if (profile.isPending) {
    photoView = { kind: 'loading' };
  } else if (profile.isError) {
    photoView = { kind: 'error' };
  } else {
    photoView = {
      kind: 'ready',
      avatarUrl: profile.data.avatarUrl,
      initials: profile.data.initials,
    };
  }

  let body: ReactNode = null;
  if (fixtureState === 'loading') {
    body = LINK_FORM_SKELETON;
  } else if (fixtureState !== undefined) {
    const fixtureLinks =
      fixtureState === 'empty'
        ? { linkedinUrl: null, githubUrl: null }
        : {
            linkedinUrl: 'https://www.linkedin.com/in/ada',
            githubUrl: 'https://github.com/ada',
          };
    body = (
      <ProfileLinkForm
        linkedinUrl={fixtureLinks.linkedinUrl}
        githubUrl={fixtureLinks.githubUrl}
        onDone={leaveScreen}
      />
    );
  } else if (links.isPending) {
    body = LINK_FORM_SKELETON;
  } else if (links.isError) {
    body = <QueryError onRetry={() => void links.refetch()} isRetrying={links.isFetching} />;
  } else {
    body = (
      <ProfileLinkForm
        linkedinUrl={links.data.linkedinUrl}
        githubUrl={links.data.githubUrl}
        onDone={popOnce}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profile.editProfile.title')}
        onBack={leaveScreen}
        backFallback={PROFILE_TAB_HREF}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <ProfilePhotoSection
          view={photoView}
          action={avatarAction}
          error={avatarError}
          isFetching={profile.isFetching}
          onRetry={() => void profile.refetch()}
          onChange={choosePhotoSource}
          onRemove={requestRemoveAvatar}
        />
        {body}
      </TabScreenScrollView>
      {confirmDialog}
    </View>
  );
}
