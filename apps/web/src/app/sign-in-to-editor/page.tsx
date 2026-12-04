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

/** Return to this page with the same editor selection after verification. */
function editorReturnPath(source: string, pathParam: NextAppSearchParams['path']): string {
  const query = new URLSearchParams({ source });
  const path = Array.isArray(pathParam) ? pathParam[0] : pathParam;
  if (typeof path === 'string' && path) query.set('path', path);
  return `/sign-in-to-editor?${query.toString()}`;
}

export default async function RedirectPage({
  searchParams,
}: {
  searchParams: NextAppSearchParamsPromise;
}) {
  const params = await searchParams;
  const { extensionUrl, ideName, urlScheme, logoSrc, editor } = getExtensionUrl(
    params,
    await cookies()
  );

  // The manual (web) page keeps the legacy key for the existing cohort. The
  // editor deep link instead hands the client a marker and starts its own
  // sign-in flow, so no credential is created for the custom-scheme URL.
  const usesManagedEditorEnrollment =
    process.env.EDITOR_DEEPLINK_TOKEN_ISSUER === 'uts' && urlScheme !== 'web';

  const user = await getUserFromSessionForCredentialIssuanceOrRedirect(
    usesManagedEditorEnrollment
      ? `/users/sign_in?callbackPath=${encodeURIComponent(
          editorReturnPath(editor.source, params.path)
        )}`
      : '/users/sign_in?callbackPath=/sign-in-to-editor'
  );

  if (user.has_validation_stytch === null) {
    // account-status does stytch verification and redirects to welcome when that's done
    redirect(
      usesManagedEditorEnrollment
        ? `/account-verification?callbackPath=${encodeURIComponent(
            editorReturnPath(editor.source, params.path)
          )}`
        : '/account-verification'
    );
  }

  const kiloToken = usesManagedEditorEnrollment
    ? undefined
    : await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  // The client only handles the root and the profile path; any other suffix
  // falls back to the root so the server never emits an unroutable marker.
  const requestedPath = Array.isArray(params.path) ? params.path[0] : params.path;
  const appendedPath = requestedPath ? `/${encodeURIComponent(requestedPath)}` : '';
  const rootUrl =
    appendedPath && extensionUrl.endsWith(appendedPath)
      ? extensionUrl.slice(0, -appendedPath.length)
      : extensionUrl;
  const handoffBaseUrl = requestedPath === 'profile' ? extensionUrl : rootUrl;
  const url = kiloToken
    ? `${extensionUrl}?token=${kiloToken}`
    : `${handoffBaseUrl}?handoff=${IDE_ENROLLMENT_HANDOFF}`;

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

  // JetBrains has no marker consumer, so show keyless sign-in instructions
  // instead of launching a custom-scheme URL.
  if (usesManagedEditorEnrollment && editor.scheme === 'jetbrains') {
    return (
      <KiloCardLayout title={`Sign in to ${ideName}`}>
        <ManualSetupSteps ideDescription={ideName} />
        <div className="mt-4">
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
