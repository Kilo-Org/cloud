import { z } from 'zod';
import {
  EXTRACTION_SERVICE_USER_AGENT,
  EXTRACTION_SERVICE_VERSION,
  EXTRACTION_SYSTEM_PROMPT,
  EXTRACTION_TOOL_NAME,
  SUBMIT_EXTRACTION_TOOL,
  buildExtractionPrompt,
  createFallbackExtraction,
  parseExtractionResult,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import type { SecurityFindingRecord } from './db/queries.js';
import { extractJsonContent } from './json-content.js';
import { logger } from './logger.js';
import type { SecurityFindingSandboxAnalysis } from './types.js';

const ExtractionResponseSchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(
            z.object({
              type: z.literal('function'),
              function: z.object({ name: z.string(), arguments: z.string() }),
            })
          )
          .optional(),
      }),
    })
  ),
});

export async function extractSandboxAnalysis(params: {
  finding: Pick<
    SecurityFindingRecord,
    | 'id'
    | 'package_name'
    | 'package_ecosystem'
    | 'severity'
    | 'dependency_scope'
    | 'cve_id'
    | 'ghsa_id'
    | 'title'
    | 'vulnerable_version_range'
    | 'patched_version'
  >;
  rawMarkdown: string;
  authToken: string;
  model: string;
  backendBaseUrl: string;
  organizationId?: string;
}): Promise<SecurityFindingSandboxAnalysis> {
  const headers = new Headers({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.authToken}`,
    'X-KiloCode-Version': EXTRACTION_SERVICE_VERSION,
    'User-Agent': EXTRACTION_SERVICE_USER_AGENT,
  });
  if (params.organizationId) headers.set('X-KiloCode-OrganizationId', params.organizationId);

  try {
    const response = await fetch(`${params.backendBaseUrl}/api/openrouter/chat/completions`, {
      method: 'POST',
      headers,
      redirect: 'manual',
      body: JSON.stringify({
        model: params.model,
        messages: [
          { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
          { role: 'user', content: buildExtractionPrompt(params.finding, params.rawMarkdown) },
        ],
        tools: [SUBMIT_EXTRACTION_TOOL],
        tool_choice: 'auto',
        stream: false,
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) {
      logger.error('Extraction request failed', {
        status: response.status,
        finding_id: params.finding.id,
      });
      return createFallbackExtraction(params.rawMarkdown, `API error: ${response.status}`);
    }
    const parsedResponse = ExtractionResponseSchema.safeParse(await response.json());
    if (!parsedResponse.success) {
      return createFallbackExtraction(params.rawMarkdown, 'Invalid response shape');
    }

    const message = parsedResponse.data.choices[0]?.message;
    const toolCall = message?.tool_calls?.find(
      candidate => candidate.function.name === EXTRACTION_TOOL_NAME
    );
    const structuredJson = toolCall?.function.arguments ?? extractJsonContent(message?.content);
    if (!structuredJson) {
      return createFallbackExtraction(params.rawMarkdown, 'Structured response missing');
    }

    return (
      parseExtractionResult(structuredJson, params.rawMarkdown, params.model, params.finding) ??
      createFallbackExtraction(params.rawMarkdown, 'Structured response invalid')
    );
  } catch (error) {
    logger.error('Extraction call threw', {
      finding_id: params.finding.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return createFallbackExtraction(
      params.rawMarkdown,
      error instanceof Error ? error.message : 'Unknown extraction error'
    );
  }
}
