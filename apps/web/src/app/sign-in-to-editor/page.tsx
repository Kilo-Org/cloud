import { OpenCodeEditor } from '@/components/auth/OpenCodeEditor';
import { DelayedLinks } from '@/components/auth/DelayedLinks';
import { getExtensionUrl } from '@/components/auth/getExtensionUrl';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { getUserFromSessionForCredentialIssuanceOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { KiloCardLayout } from '@/components/KiloCardLayout';
import { ManualSetupSteps } from '@/components/auth/ManualSetupSteps';
import { OpenIdeAutomatically } from '@/components/auth/OpenIdeAutomatically';

/** Marker passed to a managed editor instead of an API key. */
const IDE_ENROLLMENT_HANDOFF = 'ide-enrollment';

export default async function RedirectPage({
  searchParams,
}: {
  searchParams: NextAppSearchParamsPromise;
}) {
  const { extensionUrl, ideName, urlScheme, logoSrc } = getExtensionUrl(
    await searchParams,
    await cookies()
  );
  const user = await getUserFromSessionForCredentialIssuanceOrRedirect(
    '/users/sign_in?callbackPath=/sign-in-to-editor'
  );

  if (user.has_validation_stytch === null) {
    // account-status does stytch verification and redirects to welcome when that's done
    redirect('/account-verification');
  }

  // The manual (web) page keeps the legacy key for the existing cohort. The
  // editor deep link instead hands the client a marker and starts its own
  // sign-in flow, so no credential is created for the custom-scheme URL.
  const usesManagedEditorEnrollment =
    process.env.EDITOR_DEEPLINK_TOKEN_ISSUER === 'uts' && urlScheme !== 'web';
  const kiloToken = usesManagedEditorEnrollment
    ? undefined
    : await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  const url = kiloToken
    ? `${extensionUrl}?token=${kiloToken}`
    : `${extensionUrl}?handoff=${IDE_ENROLLMENT_HANDOFF}`;

  if (urlScheme === 'web') {
    return (
      <KiloCardLayout title="Web IDE Authentication">
        <ManualSetupSteps kiloToken={kiloToken} />
        <div className="mt-8">
          <DelayedLinks />
        </div>
      </KiloCardLayout>
    );
  }

  return (
    <>
      <OpenCodeEditor url={url} />
      <KiloCardLayout contentClassName="">
        <OpenIdeAutomatically url={url} ideName={ideName} logoSrc={logoSrc} kiloToken={kiloToken} />
        <div className="mt-4">
          <DelayedLinks />
        </div>
      </KiloCardLayout>
    </>
  );
}
