import { describe, expect, it, jest, beforeAll, beforeEach } from '@jest/globals';
import type * as securityFindingsModule from '@/lib/security-agent/db/security-findings';
import type * as securityAnalysisModule from '@/lib/security-agent/db/security-analysis';
import type * as triageModule from './triage-service';
import type * as tokensModule from '@/lib/auth/kilo-token-signing';
import type { User } from '@kilocode/db/schema';
import type { SessionSnapshot } from '@/lib/session-ingest-client';
import type { startSecurityAnalysis as startSecurityAnalysisType } from './analysis-service';
import type { extractLastAssistantMessage as extractLastAssistantMessageType } from './analysis-service';
import { deriveCallbackToken } from '@kilocode/worker-utils/callback-token';

const mockGetSecurityFindingById = jest.fn() as jest.MockedFunction<
  typeof securityFindingsModule.getSecurityFindingById
>;
const mockUpdateAnalysisStatus = jest.fn() as jest.MockedFunction<
  typeof securityAnalysisModule.updateAnalysisStatus
>;
const mockTryAcquireAnalysisStartLease = jest.fn() as jest.MockedFunction<
  typeof securityAnalysisModule.tryAcquireAnalysisStartLease
>;
const mockTriageSecurityFinding = jest.fn() as jest.MockedFunction<
  typeof triageModule.triageSecurityFinding
>;
const mockGenerateApiToken = jest.fn() as jest.MockedFunction<typeof tokensModule.generateApiToken>;
const mockGenerateCloudAgentWorkflowToken = jest.fn() as jest.MockedFunction<
  typeof tokensModule.generateCloudAgentWorkflowToken
>;
const mockGenerateWorkflowGatewayToken = jest.fn() as jest.MockedFunction<
  typeof tokensModule.generateWorkflowGatewayToken
>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockPrepareSession = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockInitiateFromPreparedSession = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockCleanupSession = jest.fn<any>();
const mockInfoLogger = jest.fn();
const mockErrorLogger = jest.fn();

jest.mock('@/lib/security-agent/db/security-findings', () => ({
  getSecurityFindingById: mockGetSecurityFindingById,
}));

const mockClearAnalysisStatus = jest.fn() as jest.MockedFunction<
  typeof securityAnalysisModule.clearAnalysisStatus
>;

jest.mock('@/lib/security-agent/db/security-analysis', () => ({
  updateAnalysisStatus: mockUpdateAnalysisStatus,
  clearAnalysisStatus: mockClearAnalysisStatus,
  tryAcquireAnalysisStartLease: mockTryAcquireAnalysisStartLease,
  AUTO_ANALYSIS_MAX_ATTEMPTS: 5,
  AUTO_ANALYSIS_OWNER_CAP: 2,
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isResourceTokenIssuanceEnabled: () => false,
}));
jest.mock('@/lib/web-config.server', () => ({
  CALLBACK_TOKEN_SECRET: 'test-callback-token-secret',
}));

jest.mock('./triage-service', () => ({
  triageSecurityFinding: mockTriageSecurityFinding,
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: mockGenerateApiToken,
  generateCloudAgentWorkflowToken: mockGenerateCloudAgentWorkflowToken,
  generateWorkflowGatewayToken: mockGenerateWorkflowGatewayToken,
  TOKEN_EXPIRY: { oneHour: 3600 },
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(() => ({
    prepareSession: mockPrepareSession,
    initiateFromPreparedSession: mockInitiateFromPreparedSession,
    cleanupSession: mockCleanupSession,
  })),
  InsufficientCreditsError: class InsufficientCreditsError extends Error {
    readonly httpStatus = 402;
    readonly code = 'PAYMENT_REQUIRED';
    constructor(message = 'Insufficient credits') {
      super(message);
      this.name = 'InsufficientCreditsError';
    }
  },
}));

jest.mock('./auto-dismiss-service', () => ({
  maybeAutoDismissAnalysis: jest.fn(() => Promise.resolve()),
}));

jest.mock('./extraction-service', () => ({
  extractSandboxAnalysis: jest.fn(() => Promise.resolve()),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: (_scope: string, level: string) =>
    level === 'error' ? mockErrorLogger : mockInfoLogger,
}));

let startSecurityAnalysis: typeof startSecurityAnalysisType;
let extractLastAssistantMessage: typeof extractLastAssistantMessageType;

beforeAll(async () => {
  ({ startSecurityAnalysis, extractLastAssistantMessage } = await import('./analysis-service'));
});

describe('analysis-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTryAcquireAnalysisStartLease.mockResolvedValue(true);
    mockGenerateCloudAgentWorkflowToken.mockResolvedValue('cloud-agent-token');
    mockGenerateWorkflowGatewayToken.mockResolvedValue('gateway-token');
  });

  it('does not start when start lease cannot be acquired', async () => {
    const findingId = 'finding-lease-miss';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      status: 'fixed',
      analysis_status: 'running',
    } as Awaited<ReturnType<typeof mockGetSecurityFindingById>>);
    mockTryAcquireAnalysisStartLease.mockResolvedValue(false);

    const result = await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
    });

    expect(result).toEqual({
      started: false,
      error: "Finding status is 'fixed', analysis requires 'open' status",
      errorCode: 'FINDING_NOT_ELIGIBLE',
    });
    expect(mockUpdateAnalysisStatus).not.toHaveBeenCalledWith(findingId, 'pending');
  });

  it('reports analysis in progress when lease is held for an open finding', async () => {
    const findingId = 'finding-lease-busy';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    mockGetSecurityFindingById.mockResolvedValue({
      id: findingId,
      status: 'open',
      analysis_status: 'running',
    } as Awaited<ReturnType<typeof mockGetSecurityFindingById>>);
    mockTryAcquireAnalysisStartLease.mockResolvedValue(false);

    const result = await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
    });

    expect(result).toEqual({
      started: false,
      error: 'Analysis already in progress',
      errorCode: 'ANALYSIS_IN_PROGRESS',
    });
    expect(mockUpdateAnalysisStatus).not.toHaveBeenCalledWith(findingId, 'pending');
  });

  it('passes organization id to cloud-agent-next prepareSession', async () => {
    const organizationId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
    const findingId = 'finding-123';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      owned_by_organization_id: organizationId,
      owned_by_user_id: null,
      source: 'dependabot',
      source_id: '42',
      status: 'open',
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'high',
      dependency_scope: 'runtime',
      cve_id: 'CVE-2021-12345',
      ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
      title: 'Prototype Pollution in lodash',
      description: 'A detailed description of the vulnerability',
      vulnerable_version_range: '< 4.17.21',
      patched_version: '4.17.21',
      manifest_path: 'package.json',
      cwe_ids: ['CWE-1321'],
      cvss_score: '7.5',
      raw_data: { updated_at: '2026-01-15T00:00:00.000Z' },
    };

    mockGetSecurityFindingById.mockResolvedValue(
      mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
    );
    mockUpdateAnalysisStatus.mockResolvedValue(true);
    mockTriageSecurityFinding.mockResolvedValue({
      needsSandboxAnalysis: true,
      needsSandboxReasoning: 'Runtime dependency with high severity',
      suggestedAction: 'analyze_codebase',
      confidence: 'high',
      triageAt: new Date().toISOString(),
    });
    mockGenerateApiToken.mockResolvedValue('test-token');
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'ses-agent-123',
      kiloSessionId: 'ses_kilo-123',
    });
    mockInitiateFromPreparedSession.mockResolvedValue({
      cloudAgentSessionId: 'ses-agent-123',
      executionId: 'exec-123',
      status: 'started',
      streamUrl: 'wss://example.com/stream',
    });

    const result = await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
      triageModel: 'anthropic/claude-sonnet-4',
      analysisModel: 'anthropic/claude-opus-4.6',
      organizationId,
    });

    expect(result.started).toBe(true);
    expect(result.triageOnly).toBe(false);
    const expectedCallbackToken = await deriveCallbackToken({
      secret: 'test-callback-token-secret',
      scope: 'security-analysis-callback',
      resourceParts: [findingId],
    });
    expect(mockPrepareSession).toHaveBeenCalledWith(
      expect.objectContaining({
        kilocodeOrganizationId: organizationId,
        githubRepo: 'acme/repo',
        githubToken: 'gh-token',
        mode: 'code',
        model: 'anthropic/claude-opus-4.6',
        callbackTarget: expect.objectContaining({
          url: expect.stringContaining(`/api/internal/security-analysis-callback/${findingId}`),
          headers: { 'X-Callback-Token': expectedCallbackToken },
        }),
      })
    );
    expect(mockTriageSecurityFinding).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'anthropic/claude-sonnet-4' })
    );
    expect(mockUpdateAnalysisStatus).toHaveBeenCalledWith(
      findingId,
      'pending',
      expect.objectContaining({
        analysis: expect.objectContaining({
          findingDataSnapshot: expect.objectContaining({
            schemaVersion: 1,
            sourceId: '42',
            sourceUpdatedAt: '2026-01-15T00:00:00.000Z',
            packageName: 'lodash',
          }),
        }),
      })
    );
    expect(mockInitiateFromPreparedSession).toHaveBeenCalledWith({
      cloudAgentSessionId: 'ses-agent-123',
    });
  });

  it('rejects a personal finding owned by another user before minting credentials', async () => {
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;
    mockGetSecurityFindingById.mockResolvedValue({
      id: 'finding-other-user',
      owned_by_organization_id: null,
      owned_by_user_id: 'user-2',
      status: 'open',
    } as Awaited<ReturnType<typeof mockGetSecurityFindingById>>);

    await expect(
      startSecurityAnalysis({
        findingId: 'finding-other-user',
        user,
        githubRepo: 'acme/repo',
        githubToken: 'gh-token',
      })
    ).resolves.toEqual({
      started: false,
      error: 'Analysis organization does not match the finding owner',
    });
    expect(mockGenerateCloudAgentWorkflowToken).not.toHaveBeenCalled();
    expect(mockGenerateWorkflowGatewayToken).not.toHaveBeenCalled();
  });

  it('uses triageModel for triage and analysisModel for sandbox session', async () => {
    const findingId = 'finding-model-split';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'high',
      dependency_scope: 'runtime',
      cve_id: null,
      ghsa_id: null,
      title: 'Test vulnerability',
      description: null,
      vulnerable_version_range: null,
      patched_version: null,
      manifest_path: null,
    };

    mockGetSecurityFindingById.mockResolvedValue(
      mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
    );
    mockUpdateAnalysisStatus.mockResolvedValue(true);
    mockTriageSecurityFinding.mockResolvedValue({
      needsSandboxAnalysis: true,
      needsSandboxReasoning: 'Needs analysis',
      suggestedAction: 'analyze_codebase',
      confidence: 'high',
      triageAt: new Date().toISOString(),
    });
    mockGenerateApiToken.mockResolvedValue('test-token');
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'agent-session-split',
      kiloSessionId: 'ses_kilo-split',
    });
    mockInitiateFromPreparedSession.mockResolvedValue({
      cloudAgentSessionId: 'agent-session-split',
      executionId: 'exec-split',
      status: 'started',
      streamUrl: 'wss://example.com/stream',
    });

    await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
      triageModel: 'anthropic/claude-sonnet-4.5',
      analysisModel: 'x-ai/grok-code-fast-1',
    });

    expect(mockTriageSecurityFinding).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'anthropic/claude-sonnet-4.5' })
    );
    expect(mockPrepareSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'x-ai/grok-code-fast-1' })
    );
  });

  it('stores session IDs after prepareSession', async () => {
    const findingId = 'finding-456';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'high',
      dependency_scope: 'runtime',
      cve_id: null,
      ghsa_id: null,
      title: 'Test vulnerability',
      description: null,
      vulnerable_version_range: null,
      patched_version: null,
      manifest_path: null,
    };

    mockGetSecurityFindingById.mockResolvedValue(
      mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
    );
    mockUpdateAnalysisStatus.mockResolvedValue(true);
    mockTriageSecurityFinding.mockResolvedValue({
      needsSandboxAnalysis: true,
      needsSandboxReasoning: 'Needs analysis',
      suggestedAction: 'analyze_codebase',
      confidence: 'medium',
      triageAt: new Date().toISOString(),
    });
    mockGenerateApiToken.mockResolvedValue('test-token');
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'agent-session-abc',
      kiloSessionId: 'ses_kilo-abc',
    });
    mockInitiateFromPreparedSession.mockResolvedValue({
      cloudAgentSessionId: 'agent-session-abc',
      executionId: 'exec-abc',
      status: 'started',
      streamUrl: 'wss://example.com/stream',
    });

    await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
    });

    // Verify session IDs were stored via updateAnalysisStatus('running', ...)
    expect(mockUpdateAnalysisStatus).toHaveBeenCalledWith(findingId, 'running', {
      sessionId: 'agent-session-abc',
      cliSessionId: 'ses_kilo-abc',
    });
  });

  it('returns triageOnly when sandbox analysis is not needed', async () => {
    const findingId = 'finding-triage';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'low',
      dependency_scope: 'development',
      cve_id: null,
      ghsa_id: null,
      title: 'Low severity dev dep',
      description: null,
      vulnerable_version_range: null,
      patched_version: null,
      manifest_path: null,
    };

    mockGetSecurityFindingById.mockResolvedValue(
      mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
    );
    mockUpdateAnalysisStatus.mockResolvedValue(true);
    mockTriageSecurityFinding.mockResolvedValue({
      needsSandboxAnalysis: false,
      needsSandboxReasoning: 'Dev dependency, low severity',
      suggestedAction: 'dismiss',
      confidence: 'high',
      triageAt: new Date().toISOString(),
    });
    mockGenerateApiToken.mockResolvedValue('test-token');

    const result = await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
    });

    expect(result.started).toBe(true);
    expect(result.triageOnly).toBe(true);
    // prepareSession should NOT be called for triage-only
    expect(mockPrepareSession).not.toHaveBeenCalled();
  });

  it('handles initiateFromPreparedSession failure and cleans up', async () => {
    const findingId = 'finding-fail';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'high',
      dependency_scope: 'runtime',
      cve_id: null,
      ghsa_id: null,
      title: 'Test vulnerability',
      description: null,
      vulnerable_version_range: null,
      patched_version: null,
      manifest_path: null,
    };

    mockGetSecurityFindingById.mockResolvedValue(
      mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
    );
    mockUpdateAnalysisStatus.mockResolvedValue(true);
    mockTriageSecurityFinding.mockResolvedValue({
      needsSandboxAnalysis: true,
      needsSandboxReasoning: 'Needs analysis',
      suggestedAction: 'analyze_codebase',
      confidence: 'medium',
      triageAt: new Date().toISOString(),
    });
    mockGenerateApiToken.mockResolvedValue('test-token');
    mockPrepareSession.mockResolvedValue({
      cloudAgentSessionId: 'agent-session-xyz',
      kiloSessionId: 'ses_kilo-xyz',
    });
    mockInitiateFromPreparedSession.mockRejectedValue(new Error('Sandbox unavailable'));
    mockCleanupSession.mockResolvedValue({ success: true });

    const result = await startSecurityAnalysis({
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
    });

    expect(result.started).toBe(false);
    expect(result.error).toBe('Sandbox analysis failed to start. Please try again.');
    expect(result.errorCode).toBe('SANDBOX_FAILED');
    // Should attempt to clean up the prepared session
    expect(mockCleanupSession).toHaveBeenCalledWith('agent-session-xyz');
    // Should mark finding as failed
    expect(mockUpdateAnalysisStatus).toHaveBeenCalledWith(findingId, 'failed', {
      error: 'Sandbox analysis failed to start. Please try again.',
    });
  });

  describe('analysis_mode', () => {
    const findingId = 'finding-mode-test';
    const user = { id: 'user-1', google_user_email: 'test@example.com' } as User;

    const mockFinding = {
      id: findingId,
      analysis_status: 'new',
      repo_full_name: 'acme/repo',
      package_name: 'lodash',
      package_ecosystem: 'npm',
      severity: 'high',
      dependency_scope: 'runtime',
      cve_id: 'CVE-2021-12345',
      ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
      title: 'Prototype Pollution in lodash',
      description: 'A detailed description of the vulnerability',
      vulnerable_version_range: '< 4.17.21',
      patched_version: '4.17.21',
      manifest_path: 'package.json',
    };

    const baseParams = {
      findingId,
      user,
      githubRepo: 'acme/repo',
      githubToken: 'gh-token',
      triageModel: 'anthropic/claude-sonnet-4' as const,
      analysisModel: 'anthropic/claude-opus-4.6' as const,
    };

    beforeEach(() => {
      mockGetSecurityFindingById.mockResolvedValue(
        mockFinding as Awaited<ReturnType<typeof mockGetSecurityFindingById>>
      );
      mockUpdateAnalysisStatus.mockResolvedValue(true);
      mockGenerateApiToken.mockResolvedValue('test-token');
      mockPrepareSession.mockResolvedValue({
        cloudAgentSessionId: 'ses-agent-mode',
        kiloSessionId: 'ses_kilo-mode',
      });
      mockInitiateFromPreparedSession.mockResolvedValue({
        cloudAgentSessionId: 'ses-agent-mode',
        executionId: 'exec-mode',
        status: 'started',
        streamUrl: 'wss://example.com/stream',
      });
    });

    it('auto mode: runs sandbox when triage recommends it', async () => {
      mockTriageSecurityFinding.mockResolvedValue({
        needsSandboxAnalysis: true,
        needsSandboxReasoning: 'Runtime dependency with high severity',
        suggestedAction: 'analyze_codebase',
        confidence: 'high',
        triageAt: new Date().toISOString(),
      });

      const result = await startSecurityAnalysis({
        ...baseParams,
        analysisMode: 'auto',
      });

      expect(result.started).toBe(true);
      expect(result.triageOnly).toBe(false);
      expect(mockTriageSecurityFinding).toHaveBeenCalled();
      expect(mockPrepareSession).toHaveBeenCalled();
    });

    it('auto mode: skips sandbox when triage says not needed', async () => {
      mockTriageSecurityFinding.mockResolvedValue({
        needsSandboxAnalysis: false,
        needsSandboxReasoning: 'Dev dependency, low risk',
        suggestedAction: 'dismiss',
        confidence: 'high',
        triageAt: new Date().toISOString(),
      });

      const result = await startSecurityAnalysis({
        ...baseParams,
        analysisMode: 'auto',
      });

      expect(result.started).toBe(true);
      expect(result.triageOnly).toBe(true);
      expect(mockTriageSecurityFinding).toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });

    it('shallow mode: never runs sandbox even when triage recommends it', async () => {
      mockTriageSecurityFinding.mockResolvedValue({
        needsSandboxAnalysis: true,
        needsSandboxReasoning: 'Runtime dependency with high severity',
        suggestedAction: 'analyze_codebase',
        confidence: 'high',
        triageAt: new Date().toISOString(),
      });

      const result = await startSecurityAnalysis({
        ...baseParams,
        analysisMode: 'shallow',
      });

      expect(result.started).toBe(true);
      expect(result.triageOnly).toBe(true);
      expect(mockTriageSecurityFinding).toHaveBeenCalled();
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });

    it('deep mode: always runs sandbox even when triage says not needed', async () => {
      mockTriageSecurityFinding.mockResolvedValue({
        needsSandboxAnalysis: false,
        needsSandboxReasoning: 'Dev dependency, low risk',
        suggestedAction: 'dismiss',
        confidence: 'high',
        triageAt: new Date().toISOString(),
      });

      const result = await startSecurityAnalysis({
        ...baseParams,
        analysisMode: 'deep',
      });

      expect(result.started).toBe(true);
      expect(result.triageOnly).toBe(false);
      expect(mockTriageSecurityFinding).toHaveBeenCalled();
      expect(mockPrepareSession).toHaveBeenCalled();
    });

    it('defaults to auto mode when analysisMode is not specified', async () => {
      mockTriageSecurityFinding.mockResolvedValue({
        needsSandboxAnalysis: false,
        needsSandboxReasoning: 'Dev dependency',
        suggestedAction: 'dismiss',
        confidence: 'high',
        triageAt: new Date().toISOString(),
      });

      const result = await startSecurityAnalysis(baseParams);

      expect(result.started).toBe(true);
      expect(result.triageOnly).toBe(true);
      expect(mockPrepareSession).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// extractLastAssistantMessage (pure function, no mocks needed)
// ---------------------------------------------------------------------------

function makeSnapshot(
  messages: Array<{
    role: string;
    parts: Array<{ type: string; text?: string; id?: string }>;
  }>
): SessionSnapshot {
  return {
    info: {},
    messages: messages.map((m, i) => ({
      info: { id: `msg_${i}`, role: m.role },
      parts: m.parts.map((p, j) => ({
        id: p.id ?? `part_${i}_${j}`,
        type: p.type,
        ...(p.text !== undefined ? { text: p.text } : {}),
      })),
    })),
  };
}

describe('extractLastAssistantMessage', () => {
  it('returns null for empty messages', () => {
    expect(extractLastAssistantMessage(makeSnapshot([]))).toBeNull();
  });

  it('returns null when no assistant messages exist', () => {
    const snapshot = makeSnapshot([{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }]);
    expect(extractLastAssistantMessage(snapshot)).toBeNull();
  });

  it('extracts text from a single assistant message', () => {
    const snapshot = makeSnapshot([
      { role: 'user', parts: [{ type: 'text', text: 'analyze this' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'The analysis shows...' }] },
    ]);
    expect(extractLastAssistantMessage(snapshot)).toBe('The analysis shows...');
  });

  it('returns the last assistant message when multiple exist', () => {
    const snapshot = makeSnapshot([
      { role: 'user', parts: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', parts: [{ type: 'text', text: 'second question' }] },
      { role: 'assistant', parts: [{ type: 'text', text: 'second answer' }] },
    ]);
    expect(extractLastAssistantMessage(snapshot)).toBe('second answer');
  });

  it('concatenates multiple text parts', () => {
    const snapshot = makeSnapshot([
      {
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Part one. ' },
          { type: 'text', text: 'Part two.' },
        ],
      },
    ]);
    expect(extractLastAssistantMessage(snapshot)).toBe('Part one. Part two.');
  });

  it('skips non-text parts (tool calls, step-finish, etc.)', () => {
    const snapshot = makeSnapshot([
      {
        role: 'assistant',
        parts: [
          { type: 'tool', text: undefined },
          { type: 'text', text: 'The result is clear.' },
          { type: 'step-finish' },
        ],
      },
    ]);
    expect(extractLastAssistantMessage(snapshot)).toBe('The result is clear.');
  });

  it('skips assistant messages with empty text and returns earlier one', () => {
    const snapshot = makeSnapshot([
      { role: 'assistant', parts: [{ type: 'text', text: 'Earlier answer with content.' }] },
      { role: 'user', parts: [{ type: 'text', text: 'followup' }] },
      { role: 'assistant', parts: [{ type: 'tool' }] },
    ]);
    expect(extractLastAssistantMessage(snapshot)).toBe('Earlier answer with content.');
  });

  it('skips parts where text is not a string', () => {
    const snapshot: SessionSnapshot = {
      info: {},
      messages: [
        {
          info: { id: 'msg_0', role: 'assistant' },
          parts: [
            { id: 'p1', type: 'text', text: undefined as unknown as string },
            { id: 'p2', type: 'text', text: 'valid text' },
          ],
        },
      ],
    };
    expect(extractLastAssistantMessage(snapshot)).toBe('valid text');
  });
});
