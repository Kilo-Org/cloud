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
  /** The shell start URL to open in the system browser. */
  url: string;
  /** Refreshes permission/config/repository queries after the browser closes. */
  onConnected: () => Promise<T>;
};

export function SecurityAgentSetup<T>({
  title,
  description,
  buttonLabel,
  url,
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
      const wait = await openAuthorizationAndWaitForReturn(url);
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
