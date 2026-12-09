import { redirect } from 'next/navigation';
import { z } from 'zod';
import { getUserFromAuthOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { DeviceAuthClient } from './DeviceAuthClient';
import { buildDeviceAuthPath, isDeviceAuthAppMode } from './device-auth-url';
import { createDeviceAuthViewerToken } from '@/lib/device-auth/device-auth-viewer-token';
import {
  getDeviceAuthPendingLink,
  getDeviceAuthRequest,
  isDeviceAuthRequestExpired,
} from '@/lib/device-auth/device-auth';
import { normalizeDeviceAuthUserCode } from '@/lib/device-auth/user-code';
import { requestingClientOfRow, type RequestingClient } from '@/lib/device-auth/requesting-client';

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const deviceAuthSearchParamsSchema = z.object({
  code: z.preprocess(value => {
    const code = Array.isArray(value) ? value[0] : value;
    // A person reads the code off one device and types it into another, so the
    // dash, stray whitespace and lower case all reach here. Normalize once, so
    // the page, the stored lookup and every redirect use one canonical code.
    return typeof code === 'string' ? normalizeDeviceAuthUserCode(code) || undefined : code;
  }, z.string().min(1).optional()),
  app: z.union([z.string(), z.array(z.string())]).optional(),
});

/**
 * The OAuth client this request asks to connect, or null when the request
 * names none (or is no longer actionable). The approver sees it and confirms
 * it before the request is approved.
 */
async function loadRequestingClient(code: string): Promise<RequestingClient | null> {
  const request = await getDeviceAuthRequest(code);
  if (!request || isDeviceAuthRequestExpired(request)) return null;
  return requestingClientOfRow(request);
}

export default async function DeviceAuthPage({ searchParams }: PageProps) {
  const params = deviceAuthSearchParamsSchema.parse(await searchParams);
  const code = params.code;

  if (!code) {
    return redirect('/');
  }

  const isAppMode = isDeviceAuthAppMode(params.app);

  // Redirect to login if not authenticated, with callback to return here
  const callbackPath = buildDeviceAuthPath(code, { app: isAppMode });
  const user = await getUserFromAuthOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  const viewerToken = await createDeviceAuthViewerToken(code, user.id);
  const requestingClient = await loadRequestingClient(code);
  const pendingLink = await getDeviceAuthPendingLink(code);

  return (
    <DeviceAuthClient
      code={code}
      viewerToken={viewerToken}
      isAppMode={isAppMode}
      requestingClient={requestingClient}
      pendingLink={pendingLink}
      user={{
        id: user.id,
        name: user.google_user_name,
        email: user.google_user_email,
        imageUrl: user.google_user_image_url,
      }}
    />
  );
}
