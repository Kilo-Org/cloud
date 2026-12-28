/**
 * MCP Prompts (`prompts/list`, `prompts/get`) for Kilo MCP.
 *
 * Exposes curated, user-invocable slash-command workflows tailored to the
 * connection's authority:
 * - General / UTS catalog connections: `explore-api-area`,
 *   `usage-and-billing-summary`, `organization-audit`.
 * - Parent-scoped Cloud Agent connections: `orchestrate-child-task`.
 */
import { z } from 'zod';
import { filterCompletions, listCatalogAreas, type CompletionResult } from './catalog-resources';
import type { Catalog, ForwardedAuth } from './types';

export type PromptArgument = {
  name: string;
  description: string;
  required: boolean;
};

export type PromptDefinition = {
  name: string;
  title: string;
  description: string;
  arguments: PromptArgument[];
};

export type PromptGetResult = {
  description: string;
  messages: Array<{
    role: 'user';
    content: {
      type: 'text';
      text: string;
    };
  }>;
};

export const promptsListParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .passthrough()
  .optional();

export const promptsGetParamsSchema = z
  .object({
    name: z.string().trim().min(1),
    arguments: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();

const GENERAL_PROMPTS: readonly PromptDefinition[] = [
  {
    name: 'explore-api-area',
    title: 'Explore Kilo API Area',
    description:
      'Inspect available queries and mutations in a Kilo API catalog area and explain how to invoke them safely.',
    arguments: [
      {
        name: 'area',
        description:
          'Catalog area name (first path segment, e.g. "models", "credits", "organizations").',
        required: true,
      },
    ],
  },
  {
    name: 'usage-and-billing-summary',
    title: 'Usage & Billing Summary',
    description:
      'Run read-only Kilo usage, credit balance, and billing queries and present a concise summary.',
    arguments: [
      {
        name: 'timeframe',
        description: 'Optional timeframe focus (e.g. "7d", "30d", "current-month").',
        required: false,
      },
    ],
  },
  {
    name: 'organization-audit',
    title: 'Organization Access & Config Audit',
    description:
      'Audit an organization’s read-only settings, model policies, and security configuration.',
    arguments: [
      {
        name: 'organizationId',
        description:
          'Optional Kilo organization UUID (defaults to the connection’s scoped organization).',
        required: false,
      },
    ],
  },
];

const CLOUD_AGENT_PROMPTS: readonly PromptDefinition[] = [
  {
    name: 'orchestrate-child-task',
    title: 'Orchestrate Child Workspace Task',
    description:
      'Launch and track a scoped Cloud Agent child workspace with exact model discovery, fresh operationKey, and callback routing.',
    arguments: [
      {
        name: 'repository',
        description: 'Target repository (e.g. "owner/repo").',
        required: true,
      },
      {
        name: 'goal',
        description:
          'Self-contained task goal, constraints, and verification requirements for the child agent.',
        required: true,
      },
    ],
  },
];

const TIMEFRAME_SUGGESTIONS = ['24h', '7d', '30d', '90d', 'current-month'] as const;

export function listPrompts(auth: ForwardedAuth): PromptDefinition[] {
  const source = auth.cloudAgentAuthority ? CLOUD_AGENT_PROMPTS : GENERAL_PROMPTS;
  return source.map(prompt => ({
    ...prompt,
    arguments: prompt.arguments.map(arg => ({ ...arg })),
  }));
}

export function getPrompt(
  auth: ForwardedAuth,
  name: string,
  rawArgs: Record<string, string> = {}
): { ok: true; result: PromptGetResult } | { ok: false; message: string } {
  const prompts = listPrompts(auth);
  const def = prompts.find(p => p.name === name);
  if (!def) {
    return { ok: false, message: `Unknown prompt "${name}".` };
  }
  for (const arg of def.arguments) {
    const val = rawArgs[arg.name];
    if (arg.required && (typeof val !== 'string' || val.trim().length === 0)) {
      return {
        ok: false,
        message: `Missing required argument "${arg.name}" for prompt "${name}".`,
      };
    }
  }

  switch (name) {
    case 'explore-api-area': {
      const area = (rawArgs['area'] ?? '').trim();
      return {
        ok: true,
        result: {
          description: def.description,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Explore the "${area}" area of the Kilo API. Read resource kilo://catalog/${encodeURIComponent(
                  area
                )} (or run search with query "${area}"), group the endpoints into read-only queries vs mutations, and summarize their required inputs without invoking any mutations.`,
              },
            },
          ],
        },
      };
    }
    case 'usage-and-billing-summary': {
      const timeframe = rawArgs['timeframe']?.trim() || '30d';
      return {
        ok: true,
        result: {
          description: def.description,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Use search to find read-only Kilo credit balance, usage analytics, and billing query endpoints for timeframe "${timeframe}", invoke only "query" paths, and report a concise structured summary. Do not invoke any mutations.`,
              },
            },
          ],
        },
      };
    }
    case 'organization-audit': {
      const orgHint =
        rawArgs['organizationId']?.trim() || auth.organizationId || 'the active organization';
      return {
        ok: true,
        result: {
          description: def.description,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Audit ${orgHint} using read-only Kilo MCP queries: search for organization settings, model preferences, security audit log, and spend alert queries, invoke only "query" endpoints, and summarize configuration and any risks.`,
              },
            },
          ],
        },
      };
    }
    case 'orchestrate-child-task': {
      const repository = (rawArgs['repository'] ?? '').trim();
      const goal = (rawArgs['goal'] ?? '').trim();
      return {
        ok: true,
        result: {
          description: def.description,
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `Orchestrate a child Cloud Agent workspace for repository "${repository}". First discover available branches (list_branches), environments (list_environments), and an exact model ID (search_models). Then call spawn_session with a fresh UUID operationKey, autoCommit: false unless publication is explicitly requested, a workspace callback target, and this self-contained task:\n\n${goal}`,
              },
            },
          ],
        },
      };
    }
    default:
      return { ok: false, message: `Unknown prompt "${name}".` };
  }
}

export function completePromptArgument(options: {
  auth: ForwardedAuth;
  promptName: string;
  argumentName: string;
  value: string;
  catalog: Catalog;
}): CompletionResult | null {
  const { auth, promptName, argumentName, value, catalog } = options;
  const def = listPrompts(auth).find(p => p.name === promptName);
  if (!def) return null;
  if (promptName === 'explore-api-area' && argumentName === 'area') {
    return filterCompletions(listCatalogAreas(catalog, auth.adminEnabled === true), value);
  }
  if (promptName === 'usage-and-billing-summary' && argumentName === 'timeframe') {
    return filterCompletions(TIMEFRAME_SUGGESTIONS, value);
  }
  if (promptName === 'organization-audit' && argumentName === 'organizationId') {
    return filterCompletions(auth.organizationId ? [auth.organizationId] : [], value);
  }
  return filterCompletions([], value);
}
