import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { auditAuthRoute, authAuditRequestFromHeaders } from '@/lib/auth/auth-audit';
import { retiredLegacyCredentialIssuanceResponse } from '@/lib/auth/legacy-credential-issuance';
import { startNativeTokenTelemetry } from '@/lib/auth/native-admission-telemetry';

export const POST = withRestTiming('/api/auth/native/token', async (request: Request) => {
  const telemetry = startNativeTokenTelemetry(request);
  telemetry.requestRejected('legacy_credential_issuance_retired');
  try {
    const response = await auditAuthRoute(
      authAuditRequestFromHeaders(request.headers, '/api/auth/native/token'),
      { action: 'auth.sign_in', metadata: { client: 'native' } },
      async () => retiredLegacyCredentialIssuanceResponse()
    );
    telemetry.emit(response.status);
    return response;
  } catch (error) {
    telemetry.emit(500);
    throw error;
  }
});
