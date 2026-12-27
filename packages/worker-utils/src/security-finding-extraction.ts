import { z } from 'zod';
import {
  SANDBOX_SUGGESTED_ACTIONS,
  SandboxSuggestedActionSchema,
  type SecurityFindingSandboxAnalysis,
} from '@kilocode/db/schema-types';

export const EXTRACTION_SERVICE_VERSION = '5.0.0';
export const EXTRACTION_SERVICE_USER_AGENT = `Kilo-Security-Extraction/${EXTRACTION_SERVICE_VERSION}`;
export const EXTRACTION_TOOL_NAME = 'submit_analysis_extraction';

export const EXTRACTION_SYSTEM_PROMPT = `You are a security analyst extracting structured data from a vulnerability analysis report.

Given the raw analysis markdown and the original vulnerability details, extract the key findings into a structured format.

## Extraction Guidelines

### isExploitable
- Set to \`true\` if the analysis indicates the vulnerability CAN be exploited in this codebase
- Set to \`false\` if the analysis indicates the vulnerability CANNOT be exploited
- Set to \`"unknown"\` if the analysis was inconclusive or couldn't determine exploitability

### exploitabilityReasoning
- Summarize the key reasoning from the analysis about why the vulnerability is/isn't exploitable
- Include specific details about how the package is used
- Mention any mitigating factors or attack vectors

### usageLocations
- Extract all file paths mentioned where the vulnerable package is used
- Include line numbers if mentioned (e.g., "src/utils/helpers.ts:42")
- If no specific locations found, return an empty array

### suggestedFix
- Extract the recommended fix from the analysis
- If a patched version is mentioned, include the upgrade command
- Be specific and actionable

### suggestedAction
Choose the most appropriate next action based on the analysis:
- \`dismiss\`: The vulnerability is NOT exploitable in this codebase. Safe to dismiss.
- \`open_pr\`: The vulnerability IS exploitable AND has a clear fix. Should open a PR to fix it.
- \`manual_review\`: Complex situation - needs human review (unclear exploitability, complex fix, or multiple options).
- \`monitor\`: Exploitable but low risk - keep open but low priority (e.g., dev dependency, limited exposure).

### summary
- Create a brief 1-2 sentence summary suitable for dashboard display
- Focus on the key finding: is it exploitable and what's the recommended action`;

export const ExtractionResultSchema = z.object({
  isExploitable: z.preprocess(
    value => {
      if (typeof value !== 'string') return value;
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
      return normalized;
    },
    z.union([z.boolean(), z.literal('unknown')])
  ),
  exploitabilityReasoning: z.string(),
  usageLocations: z.array(z.string()),
  suggestedFix: z.string(),
  suggestedAction: SandboxSuggestedActionSchema,
  summary: z.string(),
});

export type ExtractionResult = z.infer<typeof ExtractionResultSchema>;

export const SUBMIT_EXTRACTION_TOOL = {
  type: 'function' as const,
  function: {
    name: EXTRACTION_TOOL_NAME,
    description: 'Submit the extracted structured analysis from the raw markdown report',
    parameters: {
      type: 'object' as const,
      properties: {
        isExploitable: {
          oneOf: [{ type: 'boolean' as const }, { type: 'string' as const, enum: ['unknown'] }],
          description:
            'Whether the vulnerability is exploitable in this codebase. Use true if exploitable, false if not, or "unknown" if inconclusive.',
        },
        exploitabilityReasoning: {
          type: 'string' as const,
          description:
            'Detailed reasoning for the exploitability determination, summarized from the analysis.',
        },
        usageLocations: {
          type: 'array' as const,
          items: { type: 'string' as const },
          description:
            'File paths where the vulnerable package is used. Include line numbers if available (e.g., "src/utils/helpers.ts:42").',
        },
        suggestedFix: {
          type: 'string' as const,
          description: 'Specific fix recommendation extracted from the analysis.',
        },
        suggestedAction: {
          type: 'string' as const,
          enum: [...SANDBOX_SUGGESTED_ACTIONS],
          description:
            'Recommended next action: dismiss (not exploitable), open_pr (exploitable with clear fix), manual_review (needs human review), monitor (low risk, keep open).',
        },
        summary: {
          type: 'string' as const,
          description: 'Brief 1-2 sentence summary suitable for dashboard display.',
        },
      },
      required: [
        'isExploitable',
        'exploitabilityReasoning',
        'usageLocations',
        'suggestedFix',
        'suggestedAction',
        'summary',
      ],
    },
  },
};

export type ExtractionFindingInput = {
  package_name: string;
  package_ecosystem: string;
  severity: string;
  dependency_scope?: string | null;
  cve_id?: string | null;
  ghsa_id?: string | null;
  title: string;
  vulnerable_version_range?: string | null;
  patched_version?: string | null;
};

export function buildExtractionPrompt(
  finding: ExtractionFindingInput,
  rawMarkdown: string
): string {
  return `## Original Vulnerability Details

**Package**: ${finding.package_name} (${finding.package_ecosystem})
**Severity**: ${finding.severity}
**Dependency Scope**: ${finding.dependency_scope ?? 'unknown'}
**CVE**: ${finding.cve_id ?? 'N/A'}
**GHSA**: ${finding.ghsa_id ?? 'N/A'}
**Title**: ${finding.title}
**Vulnerable Versions**: ${finding.vulnerable_version_range ?? 'Unknown'}
**Patched Version**: ${finding.patched_version ?? 'No patch available'}

## Raw Analysis Report

${rawMarkdown}

Please extract the structured analysis from the report above and call the ${EXTRACTION_TOOL_NAME} tool with your findings. If tool calls are unavailable, return only a JSON object matching the tool parameters, without markdown or prose.`;
}

export function parseExtractionResult(
  argumentsJson: string,
  rawMarkdown: string,
  model: string
): SecurityFindingSandboxAnalysis | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  const result = ExtractionResultSchema.safeParse(parsed);
  if (!result.success) return null;
  return {
    ...result.data,
    extractionStatus: 'succeeded',
    rawMarkdown,
    analysisAt: new Date().toISOString(),
    modelUsed: model,
  };
}

export function createFallbackExtraction(
  rawMarkdown: string,
  reason: string
): SecurityFindingSandboxAnalysis {
  return {
    isExploitable: 'unknown',
    extractionStatus: 'failed',
    exploitabilityReasoning: `Extraction failed: ${reason}. Please review the raw analysis.`,
    usageLocations: [],
    suggestedFix: 'Review the raw analysis for fix recommendations.',
    suggestedAction: 'manual_review',
    summary: 'Analysis completed but structured extraction failed. Review raw output.',
    rawMarkdown,
    analysisAt: new Date().toISOString(),
  };
}
