/**
 * Security Finding Triage Service (Tier 1)
 *
 * Quick triage of security findings using direct LLM call with function calling.
 * Analyzes alert metadata without repo access to filter noise before expensive sandbox analysis.
 *
 * Following the Slack bot pattern from src/lib/slack-bot.ts for structured output via tools.
 */

import 'server-only';
import type OpenAI from 'openai';
import type { SecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingTriage } from '../core/types';
import { addBreadcrumb, captureException } from '@sentry/nextjs';
import { logExceptInTest, sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { DEFAULT_SECURITY_AGENT_TRIAGE_MODEL } from '../core/constants';
import { runStructuredOutputAnalysis } from './structured-output';
import type { ChatMessage } from './structured-output';

const log = sentryLogger('security-agent:triage', 'info');
const logError = sentryLogger('security-agent:triage', 'error');

const TRIAGE_SERVICE_VERSION = '5.0.0';
const TRIAGE_SERVICE_USER_AGENT = `Kilo-Security-Triage/${TRIAGE_SERVICE_VERSION}`;

/**
 * System prompt for triage analysis
 */
const TRIAGE_SYSTEM_PROMPT = `You are a security analyst performing quick triage of dependency vulnerability alerts.

Your task is to analyze the vulnerability metadata and determine if deeper codebase analysis is needed.

## Triage Guidelines

### Dismiss candidates (needsSandboxAnalysis: false, suggestedAction: 'dismiss'):
- Development dependencies with low/medium severity (test frameworks, linters, build tools)
- Vulnerabilities in packages that are clearly dev-only (jest, mocha, eslint, webpack, etc.)
- DoS vulnerabilities in CLI-only tools that don't affect production
- Low severity vulnerabilities with no known exploits

### Needs codebase analysis (needsSandboxAnalysis: true, suggestedAction: 'analyze_codebase'):
- Runtime dependencies with high/critical severity
- RCE (Remote Code Execution) vulnerabilities
- SQL injection, XSS, or authentication bypass vulnerabilities
- Vulnerabilities in core frameworks (express, react, etc.)
- Any vulnerability where exploitability depends on how the package is used

### Manual review (needsSandboxAnalysis: false, suggestedAction: 'manual_review'):
- Edge cases where you're uncertain
- Critical severity in dev dependencies
- Complex vulnerabilities that need human judgment

## Confidence Levels
- high: Clear-cut case based on metadata alone
- medium: Reasonable confidence but some uncertainty
- low: Uncertain, recommend manual review

Always err on the side of caution - if unsure, recommend codebase analysis or manual review.`;

/**
 * Tool definition for submitting triage results
 */
const SUBMIT_TRIAGE_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'submit_triage_result',
    description: 'Submit the triage analysis result for this security finding',
    parameters: {
      type: 'object',
      properties: {
        needsSandboxAnalysis: {
          type: 'boolean',
          description:
            'Whether deeper codebase analysis is needed to determine exploitability. Set to false for clear auto-dismiss cases.',
        },
        needsSandboxReasoning: {
          type: 'string',
          description:
            'Explanation of why sandbox analysis is or is not needed. Be specific about the factors considered.',
        },
        suggestedAction: {
          type: 'string',
          enum: ['dismiss', 'analyze_codebase', 'manual_review'],
          description:
            'Recommended action: dismiss for safe-to-ignore findings, analyze_codebase for deeper analysis, manual_review for uncertain cases.',
        },
        confidence: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: 'Confidence level in this triage decision.',
        },
      },
      required: ['needsSandboxAnalysis', 'needsSandboxReasoning', 'suggestedAction', 'confidence'],
    },
  },
};

/**
 * Build the user prompt with finding details
 */
function buildTriagePrompt(finding: SecurityFinding): string {
  const rawData = finding.raw_data as Record<string, unknown> | null;
  const cwes = finding.cwe_ids?.join(', ') || 'N/A';

  return `## Vulnerability Alert to Triage

**Package**: ${finding.package_name} (${finding.package_ecosystem})
**Severity**: ${finding.severity}
**Dependency Scope**: ${finding.dependency_scope || 'unknown'}
**CVE**: ${finding.cve_id || 'N/A'}
**GHSA**: ${finding.ghsa_id || 'N/A'}
**CWE IDs**: ${cwes}
**CVSS Score**: ${finding.cvss_score ?? 'N/A'}

**Title**: ${finding.title}
**Description**: ${finding.description || 'No description available'}

**Vulnerable Versions**: ${finding.vulnerable_version_range || 'Unknown'}
**Patched Version**: ${finding.patched_version || 'No patch available'}
**Manifest Path**: ${finding.manifest_path || 'Unknown'}

${rawData ? `**Additional Context**: ${JSON.stringify(rawData, null, 2).slice(0, 1000)}` : ''}

Please analyze this vulnerability and call the submit_triage_result tool with your assessment. If tool calls are unavailable, return only a JSON object matching the tool parameters, without markdown or prose.`;
}

/**
 * Parse triage result from tool call arguments
 */
function parseTriageResult(args: string): SecurityFindingTriage | null {
  try {
    const parsed = JSON.parse(args);

    if (typeof parsed.needsSandboxAnalysis !== 'boolean') {
      logError('Invalid needsSandboxAnalysis', { value: parsed.needsSandboxAnalysis });
      return null;
    }

    if (typeof parsed.needsSandboxReasoning !== 'string') {
      logError('Invalid needsSandboxReasoning', { value: parsed.needsSandboxReasoning });
      return null;
    }

    const validActions = ['dismiss', 'analyze_codebase', 'manual_review'];
    if (!validActions.includes(parsed.suggestedAction)) {
      logError('Invalid suggestedAction', { value: parsed.suggestedAction });
      return null;
    }

    const validConfidences = ['high', 'medium', 'low'];
    if (!validConfidences.includes(parsed.confidence)) {
      logError('Invalid confidence', { value: parsed.confidence });
      return null;
    }

    return {
      needsSandboxAnalysis: parsed.needsSandboxAnalysis,
      needsSandboxReasoning: parsed.needsSandboxReasoning,
      suggestedAction: parsed.suggestedAction,
      confidence: parsed.confidence,
      triageAt: new Date().toISOString(),
    };
  } catch (error) {
    logError('Failed to parse tool arguments', { error });
    return null;
  }
}

/**
 * Create a fallback triage result when LLM call fails
 */
function createFallbackTriage(reason: string): SecurityFindingTriage {
  return {
    needsSandboxAnalysis: true,
    needsSandboxReasoning: `Triage failed: ${reason}. Defaulting to sandbox analysis.`,
    suggestedAction: 'analyze_codebase',
    confidence: 'low',
    triageAt: new Date().toISOString(),
  };
}

/**
 * Triage a security finding using direct LLM call with function calling.
 * Returns a triage result that can be stored in the analysis field.
 *
 * @param options.finding - The security finding to triage
 * @param options.authToken - Auth token for the LLM proxy
 * @param options.model - Model to use for triage (defaults to DEFAULT_SECURITY_AGENT_TRIAGE_MODEL)
 * @param options.correlationId - Correlation ID for tracing across the analysis pipeline
 * @param options.userId - User ID for metrics tracking
 * @param options.organizationId - Optional organization ID for usage tracking
 */
export async function triageSecurityFinding(options: {
  finding: SecurityFinding;
  authToken: string;
  model?: string;
  correlationId?: string;
  userId?: string;
  organizationId?: string;
}): Promise<SecurityFindingTriage> {
  const {
    finding,
    authToken,
    model = DEFAULT_SECURITY_AGENT_TRIAGE_MODEL,
    correlationId = '',
    userId = '',
    organizationId,
  } = options;
  log('Starting triage', { correlationId, findingId: finding.id });

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: TRIAGE_SYSTEM_PROMPT,
    },
    {
      role: 'user',
      content: buildTriagePrompt(finding),
    },
  ];

  return runStructuredOutputAnalysis<SecurityFindingTriage>({
    authToken,
    version: TRIAGE_SERVICE_VERSION,
    userAgent: TRIAGE_SERVICE_USER_AGENT,
    organizationId,
    model,
    correlationId,
    userId,
    findingId: finding.id,
    messages,
    tool: SUBMIT_TRIAGE_TOOL,
    toolName: 'submit_triage_result',
    metricsMode: 'security-agent-triage',
    spanName: 'security-agent.triage',
    operation: 'triageSecurityFinding',
    category: 'security-agent.triage',
    parse: parseTriageResult,
    createFallback: createFallbackTriage,
    logError,
    noStructuredReason: 'LLM did not return a structured triage result',
    parseFailureReason: 'Failed to parse triage result',
    catchErrorLogMessage: 'Error during triage',
    catchFallbackBreadcrumb: 'Triage fallback used',
    handleApiError: ({ status, error, model, correlationId, findingId, span, fallback }) => {
      if (status === 402) {
        logExceptInTest('Triage skipped due to insufficient credits', {
          correlationId,
          findingId,
          status,
        });

        span.setAttribute('security_agent.status', 'payment_required');

        addBreadcrumb({
          category: 'security-agent.triage',
          message: 'Triage fallback used (insufficient credits)',
          level: 'info',
          data: {
            correlationId,
            findingId,
            status,
            isFallback: true,
          },
        });

        return fallback('Insufficient credits for triage API');
      }

      logError('Triage API error', {
        correlationId,
        findingId,
        status,
        model,
      });

      // Provider-side errors we expect when users pick models that are
      // delisted (404), rate-limited (408/429), or when the provider is
      // down (5xx). These are not actionable on our side.
      // All other statuses (e.g. 400/401/403) may indicate bugs in our
      // request or auth path and should still reach Sentry.
      const isProviderError = status === 404 || status === 408 || status === 429 || status >= 500;

      if (!isProviderError) {
        captureException(new Error(`Triage API error: ${status}`), {
          tags: { operation: 'triageSecurityFinding' },
          extra: {
            findingId,
            status,
            error,
            model,
            correlationId,
          },
        });
      }

      span.setAttribute('security_agent.status', 'error');

      addBreadcrumb({
        category: 'security-agent.triage',
        message: `Triage fallback used (model=${model}, status=${status})`,
        level: 'warning',
        data: { correlationId, findingId, model, isFallback: true },
      });

      return fallback(`API error: ${status}`);
    },
    onSuccess: (parsed, { correlationId, findingId, span }) => {
      span.setAttribute('security_agent.suggested_action', parsed.suggestedAction);
      span.setAttribute('security_agent.confidence', parsed.confidence);

      log('Triage complete', {
        correlationId,
        findingId,
        suggestedAction: parsed.suggestedAction,
        confidence: parsed.confidence,
        needsSandboxAnalysis: parsed.needsSandboxAnalysis,
      });
    },
  });
}
