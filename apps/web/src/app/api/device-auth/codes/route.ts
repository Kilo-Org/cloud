import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import { auditAuthRoute, authAuditRequestFromHeaders } from '@/lib/auth/auth-audit';
import { retiredLegacyCredentialIssuanceResponse } from '@/lib/auth/legacy-credential-issuance';

export const POST = withRestTiming('/api/device-auth/codes', async (request: Request) => {
  return auditAuthRoute(
    authAuditRequestFromHeaders(request.headers, '/api/device-auth/codes'),
    { action: 'auth.device_auth.create' },
    async () => retiredLegacyCredentialIssuanceResponse()
  );
});
