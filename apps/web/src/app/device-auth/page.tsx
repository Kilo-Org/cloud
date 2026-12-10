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
 * The terminal answer for a code that can no longer be approved: unknown,
 * expired, or no longer pending. It renders before any sign-in round trip, so
 * a dead code never bounces an approver through sign-in only to fail.
 */
function InvalidDeviceAuthCodeCard() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-md rounded-lg border border-border bg-card p-6 text-foreground shadow-sm">
        <h1 className="mb-2 text-lg font-semibold">This sign-in code can&apos;t be approved</h1>
        <p className="text-sm text-muted-foreground">
          This sign-in code is invalid or expired — start again on your device.
        </p>
      </div>
    </main>
  );
}

export default async function DeviceAuthPage({ searchParams }: PageProps) {
  const params = deviceAuthSearchParamsSchema.parse(await searchParams);
  const code = params.code;

  if (!code) {
    return redirect('/');
  }

  const isAppMode = isDeviceAuthAppMode(params.app);

  // Read the request row once and settle a dead code here, before sign-in or
  // the approval UI: unknown, expired, and non-pending requests are terminal.
  const request = await getDeviceAuthRequest(code);
  if (!request || isDeviceAuthRequestExpired(request) || request.status !== 'pending') {
    return <InvalidDeviceAuthCodeCard />;
  }

  // Redirect to login if not authenticated, with callback to return here
  const callbackPath = buildDeviceAuthPath(code, { app: isAppMode });
  const user = await getUserFromAuthOrRedirect(
    `/users/sign_in?callbackPath=${encodeURIComponent(callbackPath)}`
  );

  const viewerToken = await createDeviceAuthViewerToken(code, user.id);
  const requestingClient: RequestingClient | null = requestingClientOfRow(request);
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
