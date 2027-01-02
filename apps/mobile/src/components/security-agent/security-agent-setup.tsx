import { ShieldCheck } from '@/components/ui/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { EmptyState, StateAction } from '@/components/empty-state';
import { GitHubIcon } from '@/components/icons/github-icon';
import { CenteredState } from '@/components/centered-state';
import { SCREEN_GUTTER_CLASS } from '@/lib/layout';
import {
  openAuthorizationAndWaitForReturn,
  reportLateLaunchFailure,
} from '@/lib/pr-review/connect-gate-platform';

type SecurityAgentSetupProps<T> = {
  title: string;
  description: string;
  buttonLabel: string;
  /**
   * The URL to open. Undefined while the hand-off token is still being minted
   * or after a failed mint: pressing the button then mints again and only opens
   * once a URL exists, so a transient mint failure never replaces this screen
   * with an error-only page.
   */
  url?: string;
  /** Resolves the current URL (mints when the screen has none) before opening. */
  resolveUrl: () => Promise<string | undefined>;
  /** Refreshes permission/config/repository queries after the browser closes. */
  onConnected: () => Promise<T>;
};

export function SecurityAgentSetup<T>({
  title,
  description,
  buttonLabel,
  url,
  resolveUrl,
  onConnected,
}: Readonly<SecurityAgentSetupProps<T>>) {
  const [connecting, setConnecting] = useState(false);
  /**
   * Why the last press could not continue. Rendered in this body and kept
   * until a press reaches a new outcome: an app-root toast is not a visible
   * outcome here — a sheet-hosted or backgrounded setup screen leaves the
   * reader staring at an unchanged button. The body is centred on its content
   * height, so dropping the line for the length of an attempt would slide the
   * button under the finger and back; it stays until there is something truer
   * to show.
   */
  const [failure, setFailure] = useState<string | null>(null);
  const { t } = useTranslation();

  const connect = async () => {
    setConnecting(true);
    try {
      // The screen may mount without a minted URL (failed or still-pending
      // mint); resolve one now. Opening without a pre-minted token would fail
      // closed on the web side, so a failed resolution aborts the connect.
      const openUrl = (await resolveUrl()) ?? url;
      if (!openUrl) {
        setFailure(t('securityAgent.scopeEntry.setupFailed'));
        return;
      }
      const wait = await openAuthorizationAndWaitForReturn(openUrl);
      // The page opened, so the previous failure no longer describes this
      // screen; the session itself decides what comes next.
      setFailure(null);
      // A launch that fails after the app's own return edge ended the wait never
      // reaches the catch below.
      reportLateLaunchFailure(wait, {
        onFailure: () => {
          setFailure(t('securityAgent.setup.couldNotOpenGithub'));
        },
      });
      await onConnected();
    } catch {
      setFailure(t('securityAgent.setup.couldNotOpenGithub'));
    } finally {
      setConnecting(false);
    }
  };

  return (
    <CenteredState contentContainerClassName={SCREEN_GUTTER_CLASS}>
      <EmptyState
        placement="static"
        icon={ShieldCheck}
        iconSize={28}
        title={title}
        description={description}
        action={
          <StateAction
            label={buttonLabel}
            icon={GitHubIcon}
            loading={connecting}
            disabled={connecting}
            onPress={() => {
              void connect();
            }}
          />
        }
      />
      <AccessibleStatus message={failure} className="mt-3 text-center text-sm" />
    </CenteredState>
  );
}
