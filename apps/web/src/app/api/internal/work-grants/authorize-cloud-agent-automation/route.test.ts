import { expect, it, jest } from '@jest/globals';
import {
  automationWorkspaceId,
  UTS_AUTOMATION_RUNTIME_ADMISSION_PATH,
  UTS_WORK_GRANT_LINK_SCOPE,
  type AutomationRuntimeSource,
} from '@kilocode/uts-contracts';
import { activeFinding } from '../job-link';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: async () => ({ origin: 'http://localhost:3000' }),
  verifyServiceToken: async () => ({
    ok: true,
    grant: { scope: UTS_WORK_GRANT_LINK_SCOPE },
  }),
}));
jest.mock('../job-link', () => ({ activeFinding: jest.fn() }));

it.each([
  { active: true, status: 204 },
  { active: false, status: 403 },
])(
  'returns $status for a security-analysis lease when the finding is active=$active',
  async ({ active, status }) => {
    jest.mocked(activeFinding).mockResolvedValueOnce(active);
    const source = {
      scope: 'cloud-agent-next:security-analysis.control',
      grantId: '00000000-0000-4000-8000-000000000001',
      rootGrantId: '00000000-0000-4000-8000-000000000002',
      organizationId: '00000000-0000-4000-8000-000000000003',
      subject: 'security-analysis-payer',
      target: `finding:00000000-0000-4000-8000-000000000004:${'a'.repeat(64)}`,
    } satisfies AutomationRuntimeSource;
    const response = await POST(
      new Request(`http://localhost:3000${UTS_AUTOMATION_RUNTIME_ADMISSION_PATH}`, {
        method: 'POST',
        body: JSON.stringify({
          source,
          phase: 'lease',
          cloudAgentSessionId: await automationWorkspaceId(source),
        }),
      })
    );
    expect(response.status).toBe(status);
  }
);
