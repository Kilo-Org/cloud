import { OpenCodeEditor } from '@/components/auth/OpenCodeEditor';
import { DelayedLinks } from '@/components/auth/DelayedLinks';
import { getExtensionUrl } from '@/components/auth/getExtensionUrl';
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

  // The manual `web` target is its own source, not the default editor. Its static setup
  // instructions (and JetBrains', which likewise needs no hand-off) render before the session
  // gate, so a signed-out reader can follow them without signing in first.
  const returnSource = urlScheme === 'web' ? 'web' : editor.source;

  if (urlScheme === 'web') {
    return (
      <KiloCardLayout title="Web IDE Authentication">
        <ManualSetupSteps />
        <div className="mt-8">
          <DelayedLinks />
        </div>
      </KiloCardLayout>
    );
  }

  // JetBrains has no marker consumer, so show keyless sign-in instructions
  // instead of launching a custom-scheme URL.
  if (editor.scheme === 'jetbrains') {
    return (
      <KiloCardLayout title={`Sign in to ${ideName}`}>
        <ManualSetupSteps ideDescription={ideName} />
        <div className="mt-4">
          <DelayedLinks />
        </div>
      </KiloCardLayout>
    );
  }
  const user = await getUserFromSessionForCredentialIssuanceOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(editorReturnPath(returnSource, params.path))}`
  );

  if (user.has_validation_stytch === null) {
    // account-status does stytch verification and redirects to welcome when that's done
    redirect(
      `/account-verification?callbackPath=${encodeURIComponent(
        editorReturnPath(returnSource, params.path)
      )}`
    );
  }

  // The client only handles the root and the profile path; any other suffix
  // falls back to the root so the server never emits an unroutable marker.
  const requestedPath = Array.isArray(params.path) ? params.path[0] : params.path;
  const appendedPath = requestedPath ? `/${encodeURIComponent(requestedPath)}` : '';
  const rootUrl =
    appendedPath && extensionUrl.endsWith(appendedPath)
      ? extensionUrl.slice(0, -appendedPath.length)
      : extensionUrl;
  const handoffBaseUrl = requestedPath === 'profile' ? extensionUrl : rootUrl;
  const url = `${handoffBaseUrl}?handoff=${IDE_ENROLLMENT_HANDOFF}`;

  return (
    <>
      <OpenCodeEditor url={url} />
      <KiloCardLayout contentClassName="">
        <OpenIdeAutomatically url={url} ideName={ideName} logoSrc={logoSrc} />
        <div className="mt-4">
          <DelayedLinks />
        </div>
      </KiloCardLayout>
    </>
  );
}
