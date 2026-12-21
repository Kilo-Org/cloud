import { z } from 'zod';
import {
  SUBMIT_TRIAGE_TOOL,
  TRIAGE_SERVICE_USER_AGENT,
  TRIAGE_SERVICE_VERSION,
  TRIAGE_SYSTEM_PROMPT,
  TRIAGE_TOOL_NAME,
  buildTriagePrompt,
  createFallbackTriage,
  enforceTriageGuardrails,
  extractJsonContent,
  parseTriageResult,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import { logger } from './logger.js';
import type { SecurityFindingRecord } from './db/queries.js';
import type { SecurityFindingTriage } from './types.js';

const TriageResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(
            z.object({
              type: z.literal('function'),
              function: z.object({
                name: z.string(),
                arguments: z.string(),
              }),
            })
          )
          .optional(),
      }),
    })
  ),
});

export async function triageSecurityFinding(params: {
  finding: SecurityFindingRecord;
  authToken: string;
  model: string;
  backendBaseUrl: string;
  organizationId?: string;
}): Promise<SecurityFindingTriage> {
  const requestBody = {
    model: params.model,
    messages: [
      { role: 'system', content: TRIAGE_SYSTEM_PROMPT },
      { role: 'user', content: buildTriagePrompt(params.finding) },
    ],
    tools: [SUBMIT_TRIAGE_TOOL],
    tool_choice: 'auto',
    stream: false,
  };

  const headers = new Headers({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.authToken}`,
    'X-KiloCode-Version': TRIAGE_SERVICE_VERSION,
    'User-Agent': TRIAGE_SERVICE_USER_AGENT,
  });

  if (params.organizationId) {
    headers.set('X-KiloCode-OrganizationId', params.organizationId);
  }

  try {
    const response = await fetch(`${params.backendBaseUrl}/api/openrouter/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(45_000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      logger.error('Triage request failed', {
        finding_id: params.finding.id,
        status: response.status,
        error: errorText,
      });
      return createFallbackTriage(`API error: ${response.status}`);
    }

    const parsedResponse = TriageResponseSchema.safeParse(await response.json());
    if (!parsedResponse.success) {
      logger.warn('Triage response did not match expected shape', {
        finding_id: params.finding.id,
      });
      return createFallbackTriage('Invalid response shape');
    }

    const message = parsedResponse.data.choices[0]?.message;
    const toolCall = message?.tool_calls?.find(
      candidate => candidate.function.name === TRIAGE_TOOL_NAME
    );
    const structuredJson = toolCall?.function.arguments ?? extractJsonContent(message?.content);
    if (!structuredJson) {
      return createFallbackTriage('Structured response missing');
    }

    const parsedArgs = parseTriageResult(structuredJson);
    if (!parsedArgs) {
      return createFallbackTriage('Structured response invalid');
    }

    return {
      ...enforceTriageGuardrails(params.finding, parsedArgs),
      triageAt: new Date().toISOString(),
    };
  } catch (error) {
    logger.error('Triage call threw', {
      finding_id: params.finding.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return createFallbackTriage(error instanceof Error ? error.message : 'Unknown triage error');
  }
}
