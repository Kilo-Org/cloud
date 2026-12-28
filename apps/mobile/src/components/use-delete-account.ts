import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { useAuth } from '@/lib/auth/auth-context';
import { useTRPC } from '@/lib/trpc';

type DeleteAccountPhase = 'idle' | 'requesting' | 'awaiting-code' | 'executing' | 'deleted';

/** The delete flow's state and the actions the caller drives it with. */
export type DeleteAccountState = {
  phase: DeleteAccountPhase;
  isPending: boolean;
  code: string;
  canSubmitCode: boolean;
  beginDelete: () => void;
  submitCode: () => void;
  setCode: (code: string) => void;
};

type DeleteAccountChallenge = { challengeId: string; devCode?: string };

/**
 * Derive the deletion flow phase from the mutation states. Order matters:
 * a completed delete wins over an in-flight one, and a held challenge wins
 * over a still-pending challenge request.
 */
function derivePhase(state: {
  isSuccess: boolean;
  isExecuting: boolean;
  hasChallenge: boolean;
  isRequesting: boolean;
}): DeleteAccountPhase {
  if (state.isSuccess) {
    return 'deleted';
  }
  if (state.isExecuting) {
    return 'executing';
  }
  if (state.hasChallenge) {
    return 'awaiting-code';
  }
  if (state.isRequesting) {
    return 'requesting';
  }
  return 'idle';
}

/**
 * Self-service account deletion, reauthenticated with an emailed sign-in code.
 *
 * `beginDelete` requests a confirmation-code challenge. On success the hook
 * moves to `awaiting-code`; the caller renders a code field and calls
 * `submitCode`. `submitCode` sends nothing until the field holds a code, and
 * `canSubmitCode` tells the caller when it does. `code` is the text the caller's
 * uncontrolled field should show when it mounts, including the development code
 * a challenge prefills. `submitCode` executes the deletion and, on success,
 * signs the user out. Any execute failure keeps the challenge so the caller can
 * fix the blocker (or correct the code) and resubmit the same `challengeId`.
 */
export function useDeleteAccount(): DeleteAccountState {
  const trpc = useTRPC();
  const { signOut } = useAuth();

  const [challenge, setChallenge] = useState<DeleteAccountChallenge | null>(null);
  const [code, setCode] = useState('');
  const trimmedCode = code.trim();

  const requestChallenge = useMutation(
    trpc.user.requestAccountDeletionChallenge.mutationOptions({
      onSuccess: data => {
        setChallenge(data);
        if (__DEV__ && data.devCode) {
          setCode(data.devCode);
        }
      },
      onError: error => {
        announcingToast.error(error.message);
      },
    })
  );

  const executeDeletion = useMutation(
    trpc.user.requestAccountDeletion.mutationOptions({
      onSuccess: () => {
        announcingToast.success(i18n.t('profile.accountDeleted'));
        void signOut();
      },
      onError: error => {
        announcingToast.error(error.message);
      },
    })
  );

  const phase = derivePhase({
    isSuccess: executeDeletion.isSuccess,
    isExecuting: executeDeletion.isPending,
    hasChallenge: challenge !== null,
    isRequesting: requestChallenge.isPending,
  });

  const isPending = requestChallenge.isPending || executeDeletion.isPending;

  const beginDelete = () => {
    requestChallenge.mutate();
  };

  const submitCode = () => {
    if (!challenge || trimmedCode.length === 0) {
      return;
    }
    executeDeletion.mutate({ challengeId: challenge.challengeId, code: trimmedCode });
  };

  return {
    phase,
    isPending,
    // The caller's field is uncontrolled, so it seeds itself from this value
    // whenever it mounts. The hook, not the field, owns the text across an
    // unmount (Settings search replaces the default list and restores it).
    code: trimmedCode,
    canSubmitCode: trimmedCode.length > 0,
    beginDelete,
    submitCode,
    setCode,
  };
}
