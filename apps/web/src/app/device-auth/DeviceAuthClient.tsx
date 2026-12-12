'use client';

import { useState } from 'react';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Checkbox } from '@/components/ui/checkbox';
import { CheckCircle2, XCircle, Loader2, Shield, LogOut } from 'lucide-react';
import {
  closeDeviceAuthWindow,
  closeDeviceAuthWindowIfAppMode,
  getDeviceAuthOutcomeHeaderClassName,
  getDeviceAuthShellClassName,
  getDeviceAuthSignInUrl,
} from './device-auth-url';
import type { RequestingClient } from '@/lib/device-auth/requesting-client';
import { DEVICE_AUTH_REFUSAL_CODES, deviceAuthRefusalCopy } from '@/lib/device-auth/refusal-codes';
import { displaySafeText } from '@kilocode/app-shared/display-text';
import type { DeviceAuthPendingLink } from '@/lib/device-auth/device-auth';
import { getProviderById } from '@/lib/auth/provider-metadata';
import {
  SignInMethodCodeDialog,
  SignInMethodCodeStepError,
  type SignInMethodChallenge,
} from '@/components/profile/SignInMethodCodeDialog';
import {
  SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES,
  SignInMethodChangeRefusedError,
  isSignInMethodChangeRefusalCode,
} from '@/lib/auth/sign-in-method-change-codes';

type DeviceAuthClientProps = {
  code: string;
  viewerToken: string;
  isAppMode: boolean;
  /** The OAuth client this request asks to connect, when the request names one. */
  requestingClient: RequestingClient | null;
  /** The live pending account link this request carries, when it carries one. */
  pendingLink: DeviceAuthPendingLink | null;
  user: {
    /** The canonical Kilo account, so a newer sign-in is refused rather than revoked. */
    id?: string;
    name: string;
    email: string;
    imageUrl: string;
  };
};

const apiErrorSchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
});

/**
 * The refusal a route answered with: the stable code and the diagnostic copy.
 * The code decides the page's copy, so the same refusal reads the same way here
 * whatever sentence the server happened to carry.
 */
export type ApiRefusal = { code?: string; message?: string };

type ApprovalResult = { ok: true } | { ok: false; status: number; refusal: ApiRefusal };

/** The approval controls of the review card; with a pending link, two authorize choices. */
type ReviewAction = 'authorize' | 'authorize_without_link' | 'authorize_with_link' | 'deny';

/**
 * The one request the review card has in flight. Every control is closed while any runs, and only
 * the control that started it shows its progress.
 */
type ActiveAction =
  | { kind: 'idle' }
  | { kind: 'submitting'; action: ReviewAction }
  | { kind: 'signing_out' };

const IDLE: ActiveAction = { kind: 'idle' };

/** Whether an authorization adds the request's pending link: `null` when it carries none. */
const ADD_PENDING_LINK: Record<Exclude<ReviewAction, 'deny'>, boolean | null> = {
  authorize: null,
  authorize_without_link: false,
  authorize_with_link: true,
};

async function readApiRefusal(response: Response): Promise<ApiRefusal> {
  const data: unknown = await response.json().catch(() => null);
  const parsed = apiErrorSchema.safeParse(data);
  if (!parsed.success) return {};
  return {
    ...(parsed.data.error ? { code: parsed.data.error } : {}),
    ...(parsed.data.message ? { message: parsed.data.message } : {}),
  };
}

/**
 * The sentence the error card shows for a route refusal. The shared copy for a
 * known code wins, so the same refusal always reads the same way; a route that
 * still answers prose in `error` keeps its own sentence.
 */
export function refusalMessage(refusal: ApiRefusal, fallback: string): string {
  if (refusal.code) {
    const copy = deviceAuthRefusalCopy(refusal.code);
    if (copy) return copy;
  }
  // A route that still answers prose in `error` has no code to map, so show the
  // sentence it sent before falling back to the caller's own copy.
  return refusal.message ?? refusal.code ?? fallback;
}

/** Refusals after which this code can never be approved: retrying cannot help. */
const TERMINAL_DEVICE_AUTH_REFUSAL_CODES: Record<string, true> = {
  [DEVICE_AUTH_REFUSAL_CODES.requestExpired]: true,
  [DEVICE_AUTH_REFUSAL_CODES.requestNotFound]: true,
  [DEVICE_AUTH_REFUSAL_CODES.requestNotPending]: true,
  [DEVICE_AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired]: true,
};

export function isTerminalDeviceAuthRefusal(code: string | undefined): boolean {
  return code !== undefined && TERMINAL_DEVICE_AUTH_REFUSAL_CODES[code] === true;
}

/** Shown when a fetch never completes, so the card never stays in loading. */
export const DEVICE_AUTH_TRANSPORT_ERROR_MESSAGE =
  "We couldn't reach the sign-in service. Check your connection and try again.";

function getUserInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = parts[0]?.[0] ?? '';
    const last = parts.at(-1)?.[0] ?? '';
    return `${first}${last}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

/**
 * The end of an app-mode outcome. The request came from the Kilo app, which
 * opened this page in a browser, so closing it returns the person to where they
 * started. A browser is free to ignore `window.close()` on a tab that a script
 * did not open, so the control stays on screen: it retries the close, and it
 * tells the person they can dismiss the page themselves.
 */
export function DeviceAuthAppReturn() {
  return (
    <CardContent className="flex flex-col items-center gap-2">
      <Button variant="outline" className="pointer-coarse:min-h-11" onClick={closeDeviceAuthWindow}>
        Return to the app
      </Button>
      <p className="text-muted-foreground text-sm">You can close this window</p>
    </CardContent>
  );
}

export function DeviceAuthClient({
  code,
  viewerToken,
  isAppMode,
  requestingClient,
  pendingLink,
  user,
}: DeviceAuthClientProps) {
  const [status, setStatus] = useState<'review' | 'success' | 'denied' | 'error'>('review');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [errorKind, setErrorKind] = useState<'retryable' | 'terminal'>('retryable');
  const [activeAction, setActiveAction] = useState<ActiveAction>(IDLE);
  const busy = activeAction.kind !== 'idle';
  // The approver confirms the client the request names before it is approved;
  // a request that names none needs no confirmation (unchanged flow).
  const [clientConfirmed, setClientConfirmed] = useState(false);
  const needsClientConfirmation = requestingClient !== null;
  const [isCodeDialogOpen, setIsCodeDialogOpen] = useState(false);
  const [codeChallenge, setCodeChallenge] = useState<SignInMethodChallenge | null>(null);

  const displayName = user.name.trim() || user.email;
  const shellClassName = getDeviceAuthShellClassName(isAppMode);
  const outcomeHeaderClassName = getDeviceAuthOutcomeHeaderClassName();

  const signOutBrowser = useBrowserSignOut();

  const handleSignOut = () => {
    if (busy) return;
    void signOutBrowser({
      callbackUrl: getDeviceAuthSignInUrl(code, { app: isAppMode }),
      revokeAllBrowsers: false,
      ...(user.id === undefined ? {} : { expectedUserId: user.id }),
      onStart: () => setActiveAction({ kind: 'signing_out' }),
      onUnfinished: () => setActiveAction(IDLE),
    });
  };

  const redirectToSignIn = () => {
    window.location.assign(getDeviceAuthSignInUrl(code, { app: isAppMode }));
  };

  const postApproval = async (
    emailedCode?: { code: string; challengeId: string },
    addLink: boolean | null = null
  ): Promise<ApprovalResult> => {
    const response = await fetch('/api/device-auth/tokens', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        code,
        ...(requestingClient ? { confirmed_client_id: requestingClient.clientId } : {}),
        ...(pendingLink ? { add_pending_link: addLink === true } : {}),
        ...(emailedCode
          ? {
              pending_link_code: emailedCode.code,
              pending_link_challenge_id: emailedCode.challengeId,
            }
          : {}),
      }),
    });
    if (response.ok) return { ok: true };
    return { ok: false, status: response.status, refusal: await readApiRefusal(response) };
  };

  /** Ends the action on a refusal: the card shows it, and its controls open again. */
  const showRefusal = (refusal: ApiRefusal, fallback: string) => {
    setActiveAction(IDLE);
    setStatus('error');
    setErrorKind(isTerminalDeviceAuthRefusal(refusal.code) ? 'terminal' : 'retryable');
    setErrorMessage(refusalMessage(refusal, fallback));
  };

  const showApproval = (result: ApprovalResult) => {
    if (result.ok) {
      setActiveAction(IDLE);
      setStatus('success');
      closeDeviceAuthWindowIfAppMode(isAppMode);
      return;
    }
    // The page leaves for sign-in, so the controls stay closed meanwhile.
    if (result.status === 401) {
      redirectToSignIn();
      return;
    }
    showRefusal(result.refusal, 'Failed to authorize device');
  };

  const showTransportError = () => {
    setActiveAction(IDLE);
    setStatus('error');
    setErrorKind('retryable');
    setErrorMessage(DEVICE_AUTH_TRANSPORT_ERROR_MESSAGE);
  };

  // Adding a pending link to an existing account is a sign-in method link, so
  // the approval carries the code emailed for it, like Connected accounts.

  const approveWithEmailedCode = async (emailedCode: string, challengeId: string) => {
    if (busy) return;
    setActiveAction({ kind: 'submitting', action: 'authorize_with_link' });
    let result: ApprovalResult;
    try {
      result = await postApproval({ code: emailedCode, challengeId }, true);
    } catch {
      setActiveAction(IDLE);
      // Keep the dialog open with the still-valid emailed code and a transport message
      // so the user can retry Confirm without requesting another email.
      throw new SignInMethodCodeStepError(DEVICE_AUTH_TRANSPORT_ERROR_MESSAGE);
    }
    // A code refusal goes back to the dialog, which shows it there.
    const refusalCode = result.ok ? undefined : result.refusal.code;
    if (refusalCode && isSignInMethodChangeRefusalCode(refusalCode)) {
      setActiveAction(IDLE);
      throw new SignInMethodChangeRefusedError(refusalCode);
    }
    showApproval(result);
  };

  const handleAction = async (action: ReviewAction) => {
    if (busy) return;
    if (action === 'authorize_with_link' && pendingLink?.needsEmailedCode === true) {
      setIsCodeDialogOpen(true);
      return;
    }
    setActiveAction({ kind: 'submitting', action });
    setErrorMessage('');

    try {
      if (action !== 'deny') {
        showApproval(await postApproval(undefined, ADD_PENDING_LINK[action]));
        return;
      }
      // Deny: DELETE to /api/device-auth/codes/:code
      const response = await fetch(`/api/device-auth/codes/${code}`, {
        method: 'DELETE',
        headers: {
          'x-device-auth-viewer-token': viewerToken,
        },
      });

      if (!response.ok) {
        if (response.status === 401) {
          redirectToSignIn();
          return;
        }
        showRefusal(await readApiRefusal(response), 'Failed to deny device');
        return;
      }
      setActiveAction(IDLE);
      setStatus('denied');
      closeDeviceAuthWindowIfAppMode(isAppMode);
    } catch {
      // A transport failure must release loading instead of leaving the card
      // spinning forever; the error card offers the preserved review again.
      showTransportError();
    }
  };

  const submitting = (action: ReviewAction) =>
    activeAction.kind === 'submitting' && activeAction.action === action;
  const authorizeDisabled = busy || (needsClientConfirmation && !clientConfirmed);

  if (status === 'success') {
    return (
      <div className={shellClassName}>
        <Card className="w-full max-w-md">
          <CardHeader className={outcomeHeaderClassName}>
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 dark:bg-green-900">
              <CheckCircle2 className="h-10 w-10 text-green-600 dark:text-green-400" />
            </div>
            <CardTitle>Authorization Successful</CardTitle>
            <CardDescription>
              {isAppMode ? 'Return to the app to continue.' : 'You can now close this window'}
            </CardDescription>
          </CardHeader>
          {isAppMode ? <DeviceAuthAppReturn /> : null}
        </Card>
      </div>
    );
  }

  if (status === 'denied') {
    return (
      <div className={shellClassName}>
        <Card className="w-full max-w-md">
          <CardHeader className={outcomeHeaderClassName}>
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-100 dark:bg-red-900">
              <XCircle className="h-10 w-10 text-red-600 dark:text-red-400" />
            </div>
            <CardTitle>Authorization Denied</CardTitle>
            <CardDescription>
              {isAppMode ? 'Return to the app to try again.' : 'You can now close this window'}
            </CardDescription>
          </CardHeader>
          {isAppMode ? <DeviceAuthAppReturn /> : null}
        </Card>
      </div>
    );
  }

  if (status === 'error' && errorMessage) {
    return (
      <div className={shellClassName}>
        <Card className="w-full max-w-md">
          <CardHeader className={outcomeHeaderClassName}>
            <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-100 dark:bg-red-900">
              <XCircle className="h-10 w-10 text-red-600 dark:text-red-400" />
            </div>
            <CardTitle>Authorization Failed</CardTitle>
            <CardDescription>{errorMessage}</CardDescription>
          </CardHeader>
          {errorKind !== 'terminal' ? (
            <CardContent className="space-y-3">
              <Button
                className="w-full pointer-coarse:min-h-11"
                onClick={() => {
                  setStatus('review');
                  setErrorMessage('');
                }}
              >
                Try again
              </Button>
            </CardContent>
          ) : null}
          {isAppMode ? <DeviceAuthAppReturn /> : null}
        </Card>
      </div>
    );
  }

  return (
    <div className={shellClassName}>
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="bg-primary/10 mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full">
            <Shield className="text-primary h-10 w-10" />
          </div>
          <CardTitle>Authorize Device</CardTitle>
          <CardDescription>A device is requesting access to your Kilo account</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 max-[22rem]:px-2">
          <Alert>
            <AlertDescription className="text-center">
              <div className="text-muted-foreground mb-2 text-sm font-medium">
                Verification Code
              </div>
              <div className="text-2xl font-bold tracking-wider break-all">{code}</div>
            </AlertDescription>
          </Alert>

          {/* A narrow card has no room for the avatar, the identity, and Sign
              out on one line: the row overflowed the card and crushed the
              name. Stack until there is room for the inline row; a very narrow
              card also tightens its padding and stacks the identity under the
              avatar. */}
          <div className="bg-muted/40 flex flex-col gap-3 rounded-lg border p-3 max-[22rem]:flex-col max-[22rem]:items-stretch max-[22rem]:p-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-center gap-3 max-[22rem]:flex-col max-[22rem]:items-stretch">
              <Avatar className="h-9 w-9">
                <AvatarImage src={user.imageUrl} alt={displayName} />
                <AvatarFallback className="text-xs">{getUserInitials(displayName)}</AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <p className="text-muted-foreground text-xs font-medium">Signed in as</p>
                <p className="truncate text-sm font-medium">{displayName}</p>
                {user.email !== displayName ? (
                  <p className="text-muted-foreground truncate text-xs">{user.email}</p>
                ) : null}
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 self-start pointer-coarse:min-h-11 sm:self-auto max-[22rem]:w-full"
              onClick={handleSignOut}
              disabled={busy}
            >
              {activeAction.kind === 'signing_out' ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <LogOut className="mr-2 h-4 w-4" />
              )}
              Sign out
            </Button>
          </div>

          {/* What the requester reports about itself, shown before any
              approval and confirmed here. The details come from the caller,
              so the block says so rather than implying verification. A request
              that reports no app keeps the flow to the code and the signed-in
              account. */}
          {requestingClient ? (
            <div
              className="space-y-2 rounded-lg border p-4 max-[22rem]:p-2"
              data-testid="requesting-client"
            >
              <p className="text-sm font-medium">Requesting app</p>
              <p className="text-sm break-words">{displaySafeText(requestingClient.clientName)}</p>
              <dl className="text-muted-foreground space-y-1 text-xs">
                <div className="flex gap-2">
                  <dt className="shrink-0">Redirects to</dt>
                  <dd className="font-mono break-all">
                    {displaySafeText(requestingClient.redirectOrigin)}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="shrink-0">Client ID</dt>
                  <dd className="font-mono break-all">
                    {displaySafeText(requestingClient.clientId)}
                  </dd>
                </div>
              </dl>
              <p className="text-muted-foreground text-xs">
                These details come from the app that started this request.
              </p>
              <div className="flex items-start gap-2 pointer-coarse:min-h-11">
                <Checkbox
                  id="confirm-requesting-client"
                  className="mt-0.5"
                  checked={clientConfirmed}
                  onCheckedChange={setClientConfirmed}
                  disabled={busy}
                />
                <label
                  htmlFor="confirm-requesting-client"
                  className="text-sm leading-5 pointer-coarse:py-2"
                >
                  I expect this connection and recognize the destination above.
                </label>
              </div>
            </div>
          ) : null}

          {pendingLink ? (
            <div
              className="space-y-2 rounded-lg border p-4 max-[22rem]:p-2"
              data-testid="pending-link"
            >
              <p className="text-sm">
                This app also asks to add {getProviderById(pendingLink.provider).name} (
                {pendingLink.displayName || pendingLink.email}) to your account
              </p>
              {pendingLink.needsEmailedCode ? (
                <p className="text-muted-foreground text-xs">
                  To add it, enter the code we email to {user.email}.
                </p>
              ) : null}
              <p className="text-muted-foreground text-xs">
                Choose below whether this authorization also adds it.
              </p>
            </div>
          ) : null}

          <div className="space-y-2 rounded-lg border p-4 max-[22rem]:p-2">
            <p className="text-sm font-medium">This will allow the device to:</p>
            <ul className="text-muted-foreground space-y-1 text-sm">
              <li>• Access your organizations</li>
              <li>• Make API requests on your behalf</li>
              <li>• Use AI models</li>
            </ul>
          </div>

          {needsClientConfirmation && !clientConfirmed ? (
            <p className="text-muted-foreground text-xs">
              Confirm the requesting app above to authorize it.
            </p>
          ) : null}
          <div className="flex gap-3 max-[22rem]:flex-col">
            <Button
              variant="outline"
              className="flex-1 max-[22rem]:w-full max-[22rem]:px-2 pointer-coarse:min-h-11"
              onClick={() => void handleAction('deny')}
              disabled={busy}
            >
              {submitting('deny') ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Denying...
                </>
              ) : (
                'Deny'
              )}
            </Button>
            {pendingLink ? (
              <>
                <Button
                  variant="outline"
                  className="flex-1 max-[22rem]:w-full max-[22rem]:px-2 pointer-coarse:min-h-11"
                  onClick={() => void handleAction('authorize_without_link')}
                  disabled={authorizeDisabled}
                >
                  {submitting('authorize_without_link') ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Authorizing...
                    </>
                  ) : (
                    'Authorize without adding'
                  )}
                </Button>
                <Button
                  className="flex-1 max-[22rem]:w-full max-[22rem]:px-2 pointer-coarse:min-h-11"
                  onClick={() => void handleAction('authorize_with_link')}
                  disabled={authorizeDisabled}
                >
                  {submitting('authorize_with_link') ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Authorizing...
                    </>
                  ) : (
                    `Authorize and add ${getProviderById(pendingLink.provider).name}`
                  )}
                </Button>
              </>
            ) : (
              <Button
                className="flex-1 max-[22rem]:w-full max-[22rem]:px-2 pointer-coarse:min-h-11"
                onClick={() => void handleAction('authorize')}
                disabled={authorizeDisabled}
              >
                {submitting('authorize') ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Authorizing...
                  </>
                ) : (
                  'Authorize'
                )}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
      {/* Mounted only while open, like the Connected accounts cards; the page
          keeps the last code, so reopening reuses it. */}
      {pendingLink?.needsEmailedCode && isCodeDialogOpen ? (
        <SignInMethodCodeDialog
          open
          change="link"
          provider={pendingLink.provider}
          challenge={codeChallenge}
          onChallengeChange={setCodeChallenge}
          onOpenChange={setIsCodeDialogOpen}
          onError={pageError => {
            setStatus('error');
            setErrorMessage(
              SIGN_IN_METHOD_CHANGE_ERROR_MESSAGES[pageError] ?? 'Failed to authorize device'
            );
          }}
          onVerified={approveWithEmailedCode}
        />
      ) : null}
    </div>
  );
}
