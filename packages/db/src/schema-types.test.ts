import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  COUNCIL_MAX_SPECIALISTS,
  ExcludedBaseBranchNameSchema as APP_SHARED_EXCLUDED_BASE_BRANCH_NAME_SCHEMA,
  MAX_EXCLUDED_BASE_BRANCHES as APP_SHARED_MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY as APP_SHARED_MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES as APP_SHARED_MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@kilocode/app-shared/code-review';
import {
  KiloPassOrgAgreementState as APP_SHARED_KILO_PASS_ORG_AGREEMENT_STATE,
  KiloPassOrgBonusMode as APP_SHARED_KILO_PASS_ORG_BONUS_MODE,
  KiloPassOrgProcessingCondition as APP_SHARED_KILO_PASS_ORG_PROCESSING_CONDITION,
} from '@kilocode/app-shared/commerce';
import {
  SECURITY_FINDING_NOTIFICATION_KINDS as APP_SHARED_SECURITY_FINDING_NOTIFICATION_KINDS,
  SecurityAuditLogAction as APP_SHARED_SECURITY_AUDIT_LOG_ACTION,
  SecurityFindingNotificationKind as APP_SHARED_SECURITY_FINDING_NOTIFICATION_KIND,
  securityFindingNotificationKindSchema as APP_SHARED_SECURITY_FINDING_NOTIFICATION_KIND_SCHEMA,
} from '@kilocode/app-shared/security-agent';
import {
  OpenCodePromptSchema as APP_SHARED_OPEN_CODE_PROMPT_SCHEMA,
  REASONING_EFFORTS,
} from '@kilocode/app-shared/model-variants';
import {
  CUSTOM_ROUTER_MODEL_PREFIX,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
} from '@kilocode/app-shared/organizations/model-access';
import {
  ENKRYPT_DETECTOR_LIMITS as APP_SHARED_ENKRYPT_DETECTOR_LIMITS,
  ENKRYPT_PII_GROUPS as APP_SHARED_ENKRYPT_PII_GROUPS,
  ENKRYPT_REVISE_DETECTOR_ACTIONS as APP_SHARED_ENKRYPT_REVISE_DETECTOR_ACTIONS,
  ENKRYPT_RULE_RISK_CATEGORIES as APP_SHARED_ENKRYPT_RULE_RISK_CATEGORIES,
  EnkryptPiiGroupSchema as APP_SHARED_ENKRYPT_PII_GROUP_SCHEMA,
  EnkryptPolicyRuleSchema as APP_SHARED_ENKRYPT_POLICY_RULE_SCHEMA,
  MODE_SLUG_MAX_LENGTH as APP_SHARED_MODE_SLUG_MAX_LENGTH,
  MODE_TOOL_GROUPS as APP_SHARED_MODE_TOOL_GROUPS,
  ORGANIZATION_BROWSER_CONTROL_MODES as APP_SHARED_ORGANIZATION_BROWSER_CONTROL_MODES,
  ORGANIZATION_ROLES as APP_SHARED_ORGANIZATION_ROLES,
} from '@kilocode/app-shared/organizations';
import {
  ENKRYPT_DETECTOR_IDS as USAGE_CONTRACT_ENKRYPT_DETECTOR_IDS,
  ENKRYPT_GUARDRAIL_DECISIONS as USAGE_CONTRACT_ENKRYPT_GUARDRAIL_DECISIONS,
  ENKRYPT_GUARDRAIL_DIRECTIONS as USAGE_CONTRACT_ENKRYPT_GUARDRAIL_DIRECTIONS,
} from '@kilocode/usage-contracts';
import { describe, expect, it, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import * as schema from './schema';
import {
  AUTO_ANALYSIS_FAILURE_CODES,
  SECURITY_ANALYSIS_QUEUE_STATUSES,
  AgentConfigSchema,
  apiRequestLogBlobKey,
  apiRequestLogBlobSchema,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE,
  BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS,
  BYOC_SETUP_STATUSES,
  ByocSetupStatusSchema,
  CLOUD_AGENT_ACTIVE_RUN_STATUSES,
  CLOUD_AGENT_TERMINAL_RUN_STATUSES,
  CLOUD_AGENT_SESSION_RUN_STATUSES,
  isCloudAgentTerminalRunStatus,
  ByokPrivateProviderConnectionSchema,
  ByokPrivateProviderDefinitionSchema,
  ByokPrivateProviderIdSchema,
  CodeReviewCouncilConfigSchema,
  CodeReviewCouncilResultSchema,
  CustomLlmApiConfigSchema,
  CustomLlmDefinitionSchema,
  CustomLlmPublicIdSchema,
  CODE_REVIEW_TERMINAL_REASONS,
  KiloPassOrgAgreementState,
  KiloPassOrgBonusMode,
  KiloPassOrgProcessingCondition,
  ModelPricingSchema,
  MAX_MODEL_PRICING_TIERS,
  ENKRYPT_DETECTOR_IDS,
  ENKRYPT_DETECTOR_LIMITS,
  ENKRYPT_GUARDRAIL_DECISIONS,
  ENKRYPT_GUARDRAIL_DIRECTIONS,
  ENKRYPT_PII_GROUPS,
  ENKRYPT_REVISE_DETECTOR_ACTIONS,
  ENKRYPT_RULE_RISK_CATEGORIES,
  IMPACT_ADVOCATE_PROGRAM_KEY_BY_PRODUCT,
  IMPACT_REFERRAL_PRODUCT_BY_PROGRAM_KEY,
  ImpactAdvocateProgramKey,
  ImpactReferralProduct,
  getImpactAdvocateProgramKeyForProduct,
  getImpactReferralProductForProgramKey,
  resolveImpactAdvocateProgramKey,
  resolveImpactReferralProduct,
  EnkryptInputDetectorsSchema,
  EnkryptPiiGroupSchema,
  EnkryptPolicyRuleSchema,
  EnkryptInputGuardrailSettingsSchema,
  ModelsSchema,
  VercelModelsSchema,
  OpenCodePromptSchema,
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  OpenRouterPricing,
  OpenRouterProvider,
  NormalizedProvider,
  ReasoningDetailsTransformSchema,
  ReasoningEffortSchema,
  OrganizationAutoModelSettingsSchema,
  OrganizationBrowserAllowedOriginSchema,
  OrganizationModeConfigSchema,
  OrganizationBrowserControlSchema,
  ORGANIZATION_BROWSER_CONTROL_MODES,
  ORGANIZATION_ROLES,
  OrganizationSettingsSchema,
  PermissionConfigSchema,
  StoredAgentConfigSchema,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_NESTING_DEPTH,
  MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
  MAX_PERMISSION_TOOL_ENTRIES,
  normalizeOrganizationBrowserOrigin,
  SANDBOX_SUGGESTED_ACTIONS,
  SandboxSuggestedActionSchema,
  SECURITY_FINDING_NOTIFICATION_KINDS,
  SecurityAuditLogAction,
  SecurityFindingNotificationKind,
  securityFindingNotificationKindSchema,
  SecurityFindingAnalysisSchema,
  SecurityFindingSandboxAnalysisSchema,
  SecurityFindingTriageSchema,
  TRIAGE_CONFIDENCE_LEVELS,
  TRIAGE_SUGGESTED_ACTIONS,
  TriageConfidenceSchema,
  TriageSuggestedActionSchema,
  enkryptRequestLogSchema,
} from './schema-types';
import type { GatewayModel } from './schema-types';

describe('cloud agent session run status contract', () => {
  it('partitions active and terminal run statuses without overlap', () => {
    expect([...CLOUD_AGENT_ACTIVE_RUN_STATUSES, ...CLOUD_AGENT_TERMINAL_RUN_STATUSES]).toEqual([
      ...CLOUD_AGENT_SESSION_RUN_STATUSES,
    ]);
    const active = new Set<string>(CLOUD_AGENT_ACTIVE_RUN_STATUSES);
    for (const status of CLOUD_AGENT_TERMINAL_RUN_STATUSES) {
      expect(active.has(status)).toBe(false);
    }
  });

  it('identifies terminal statuses and rejects active or unrecognized values', () => {
    for (const status of CLOUD_AGENT_TERMINAL_RUN_STATUSES) {
      expect(isCloudAgentTerminalRunStatus(status)).toBe(true);
    }
    for (const status of [...CLOUD_AGENT_ACTIVE_RUN_STATUSES, 'unknown', '']) {
      expect(isCloudAgentTerminalRunStatus(status)).toBe(false);
    }
  });

  it('derives the open-run index predicate and status check constraint from the canonical tuples', () => {
    const config = getTableConfig(schema.cloud_agent_session_runs);
    const dialect = new PgDialect();

    const openIndex = config.indexes.find(
      candidate => candidate.config.name === 'IDX_cloud_agent_session_runs_open'
    );
    expect(openIndex).toBeDefined();
    if (!openIndex) throw new Error('missing open-run index');
    expect(openIndex.config.where).toBeDefined();
    if (!openIndex.config.where) throw new Error('missing open-run predicate');
    expect(dialect.sqlToQuery(openIndex.config.where as SQL).sql).toBe(
      `"cloud_agent_session_runs"."status" IN ('queued', 'accepted')`
    );

    const constraint = config.checks.find(
      check => check.name === 'cloud_agent_session_runs_status_check'
    );
    expect(constraint).toBeDefined();
    expect(dialect.sqlToQuery(constraint!.value as SQL).sql).toBe(
      `"cloud_agent_session_runs"."status" IN ('queued', 'accepted', 'completed', 'failed', 'interrupted')`
    );
  });
});

describe('BYOC setup status contract', () => {
  it('keeps the shared schema aligned with the database check constraint', () => {
    expect(BYOC_SETUP_STATUSES).toEqual(['pending', 'building', 'ready', 'failed']);
    const config = getTableConfig(schema.byoc_connections);
    const constraint = config.checks.find(check => check.name === 'byoc_connections_status_check');
    expect(constraint).toBeDefined();

    const rendered = new PgDialect().sqlToQuery(constraint!.value as SQL).sql;
    const expectedInList = BYOC_SETUP_STATUSES.map(status => `'${status}'`).join(', ');
    expect(rendered).toContain(`IN (${expectedInList})`);
    for (const status of BYOC_SETUP_STATUSES) {
      expect(ByocSetupStatusSchema.safeParse(status).success).toBe(true);
    }
    for (const status of ['unknown', 'READY', '']) {
      expect(ByocSetupStatusSchema.safeParse(status).success).toBe(false);
    }
  });
});

describe('security analysis queue failure code constraint', () => {
  it('renders the database check from the canonical failure code tuple', () => {
    const config = getTableConfig(schema.security_analysis_queue);
    const constraint = config.checks.find(
      check => check.name === 'security_analysis_queue_failure_code_check'
    );
    expect(constraint).toBeDefined();

    const rendered = new PgDialect().sqlToQuery(constraint!.value as SQL).sql;
    const expected = `"security_analysis_queue"."failure_code" IS NULL OR "security_analysis_queue"."failure_code" IN (\n        ${AUTO_ANALYSIS_FAILURE_CODES.map(code => `'${code}'`).join(',\n        ')}\n      )`;
    expect(rendered).toBe(expected);
  });
});

describe('security audit log action contract', () => {
  it('re-exports the canonical action object by reference', () => {
    expect(SecurityAuditLogAction).toBe(APP_SHARED_SECURITY_AUDIT_LOG_ACTION);
  });
});

describe('security analysis queue status contract', () => {
  it('pins the lifecycle status values and their constraint ordering', () => {
    expect(SECURITY_ANALYSIS_QUEUE_STATUSES).toEqual([
      'queued',
      'pending',
      'running',
      'failed',
      'completed',
    ]);
  });

  it('renders the database check from the canonical status tuple', () => {
    const config = getTableConfig(schema.security_analysis_queue);
    const constraint = config.checks.find(
      check => check.name === 'security_analysis_queue_status_check'
    );
    expect(constraint).toBeDefined();

    const rendered = new PgDialect().sqlToQuery(constraint!.value as SQL).sql;
    const expected = `"security_analysis_queue"."queue_status" IN (${SECURITY_ANALYSIS_QUEUE_STATUSES.map(status => `'${status}'`).join(', ')})`;
    expect(rendered).toBe(expected);
  });
});

describe('security finding notification kind contract', () => {
  it('re-exports the canonical kind object, tuple and schema by reference', () => {
    expect(SecurityFindingNotificationKind).toBe(APP_SHARED_SECURITY_FINDING_NOTIFICATION_KIND);
    expect(SECURITY_FINDING_NOTIFICATION_KINDS).toBe(
      APP_SHARED_SECURITY_FINDING_NOTIFICATION_KINDS
    );
    expect(securityFindingNotificationKindSchema).toBe(
      APP_SHARED_SECURITY_FINDING_NOTIFICATION_KIND_SCHEMA
    );
  });

  it('preserves the stored kind keys, values and ordering', () => {
    expect(SecurityFindingNotificationKind).toEqual({
      NewFinding: 'new_finding',
      SlaWarning: 'sla_warning',
      SlaBreach: 'sla_breach',
    });
    expect(SECURITY_FINDING_NOTIFICATION_KINDS).toEqual([
      'new_finding',
      'sla_warning',
      'sla_breach',
    ]);
  });

  it('accepts exactly the kinds rendered by the database check', () => {
    const config = getTableConfig(schema.security_finding_notifications);
    const constraint = config.checks.find(
      check => check.name === 'security_finding_notifications_kind_check'
    );
    expect(constraint).toBeDefined();

    const rendered = new PgDialect().sqlToQuery(constraint!.value as SQL).sql;
    for (const kind of SECURITY_FINDING_NOTIFICATION_KINDS) {
      expect(securityFindingNotificationKindSchema.safeParse(kind).success).toBe(true);
      expect(rendered).toContain(`'${kind}'`);
    }
    for (const kind of ['unknown', 'NewFinding', '']) {
      expect(securityFindingNotificationKindSchema.safeParse(kind).success).toBe(false);
    }
  });
});

describe('security finding analysis schemas', () => {
  it('keeps every stored analysis field through the canonical schema', () => {
    const stored = {
      triage: {
        needsSandboxAnalysis: true,
        needsSandboxReasoning: 'runtime dependency',
        suggestedAction: 'analyze_codebase' as const,
        confidence: 'high' as const,
        triageAt: '2026-01-01T00:00:00.000Z',
      },
      sandboxAnalysis: {
        isExploitable: 'unknown' as const,
        extractionStatus: 'succeeded' as const,
        exploitabilityReasoning: 'not determined',
        usageLocations: ['src/index.ts'],
        suggestedFix: 'upgrade',
        suggestedAction: 'open_pr' as const,
        summary: 'summary',
        rawMarkdown: '# report',
        analysisAt: '2026-01-01T00:00:00.000Z',
        modelUsed: 'model',
      },
      findingDataSnapshot: {
        schemaVersion: 1 as const,
        source: 'dependabot',
        sourceId: 'source-id',
        sourceUpdatedAt: null,
        repoFullName: 'org/repo',
        status: 'open',
        severity: 'high',
        packageName: 'pkg',
        packageEcosystem: 'npm',
        dependencyScope: 'runtime',
        cveId: null,
        ghsaId: 'GHSA-1',
        cweIds: ['weakness-1'],
        cvssScore: '7.5',
        title: 'title',
        description: null,
        vulnerableVersionRange: '<2.0.0',
        patchedVersion: '2.0.0',
        manifestPath: 'package.json',
      },
      rawMarkdown: '# report',
      analyzedAt: '2026-01-01T00:00:00.000Z',
      modelUsed: 'model',
      triageModel: 'triage-model',
      analysisModel: 'analysis-model',
      triggeredByUserId: 'user-id',
      manualTriageCommandId: 'command-id',
      resultReadAuth: 'sts' as const,
      correlationId: 'correlation-id',
    };

    expect(SecurityFindingAnalysisSchema.parse(stored)).toEqual(stored);
    expect(SecurityFindingTriageSchema.parse(stored.triage)).toEqual(stored.triage);
    expect(SecurityFindingSandboxAnalysisSchema.parse(stored.sandboxAnalysis)).toEqual(
      stored.sandboxAnalysis
    );
  });

  it('derives action and confidence vocabularies from canonical tuples', () => {
    expect(TriageSuggestedActionSchema.options).toEqual([...TRIAGE_SUGGESTED_ACTIONS]);
    expect(TriageConfidenceSchema.options).toEqual([...TRIAGE_CONFIDENCE_LEVELS]);
    expect(SandboxSuggestedActionSchema.options).toEqual([...SANDBOX_SUGGESTED_ACTIONS]);
    expect(TRIAGE_SUGGESTED_ACTIONS).toEqual(['dismiss', 'analyze_codebase', 'manual_review']);
    expect(TRIAGE_CONFIDENCE_LEVELS).toEqual(['high', 'medium', 'low']);
    expect(SANDBOX_SUGGESTED_ACTIONS).toEqual(['dismiss', 'open_pr', 'manual_review', 'monitor']);
  });
});

describe('code review terminal reasons', () => {
  it('includes every action-required reason exactly once', () => {
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      expect(CODE_REVIEW_TERMINAL_REASONS.filter(value => value === reason)).toHaveLength(1);
    }
  });
});

describe('CodeReviewCouncilConfigSchema', () => {
  const specialist = (id: string) => ({
    id,
    role: 'security' as const,
    name: 'Security',
    enabled: true,
    required: false,
    lens: 'security concerns',
  });

  it('accepts a council with unique specialist ids', () => {
    const result = CodeReviewCouncilConfigSchema.safeParse({
      specialists: [specialist('security'), specialist('performance')],
    });
    expect(result.success).toBe(true);
  });

  it('rejects duplicate specialist ids (a specialist must not vote twice)', () => {
    const result = CodeReviewCouncilConfigSchema.safeParse({
      specialists: [specialist('security'), specialist('security')],
    });
    expect(result.success).toBe(false);
  });

  it('accepts up to COUNCIL_MAX_SPECIALISTS specialists and rejects one more', () => {
    const specialists = Array.from({ length: COUNCIL_MAX_SPECIALISTS }, (_, index) =>
      specialist(`s${index}`)
    );
    expect(CodeReviewCouncilConfigSchema.safeParse({ specialists }).success).toBe(true);
    const overflow = [...specialists, specialist('overflow')];
    expect(CodeReviewCouncilConfigSchema.safeParse({ specialists: overflow }).success).toBe(false);
  });
});

describe('CodeReviewCouncilResultSchema', () => {
  const specialist = (id: string) => ({
    id,
    role: 'security' as const,
    name: 'Security',
    model: null,
    thinkingEffort: null,
    vote: 'pass' as const,
    highestSeverity: null,
    findings: [],
  });

  it('accepts up to COUNCIL_MAX_SPECIALISTS specialists and rejects one more', () => {
    const specialists = Array.from({ length: COUNCIL_MAX_SPECIALISTS }, (_, index) =>
      specialist(`s${index}`)
    );
    const base = { decision: 'pass', aggregationStrategy: 'unanimous' };
    expect(CodeReviewCouncilResultSchema.safeParse({ ...base, specialists }).success).toBe(true);
    const overflow = [...specialists, specialist('overflow')];
    expect(
      CodeReviewCouncilResultSchema.safeParse({ ...base, specialists: overflow }).success
    ).toBe(false);
  });
});

describe('OpenRouterProvider', () => {
  it('turns OpenRouter risks into guarantees and keeps terms and privacy links', () => {
    const parsed = OpenRouterProvider.parse({
      name: 'Anthropic',
      displayName: 'Anthropic',
      slug: 'anthropic',
      headquarters: 'US',
      dataPolicy: {
        training: false,
        retainsPrompts: true,
        canPublish: false,
        termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
        privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
      },
    });

    expect(parsed.dataPolicy).toMatchObject({ noTraining: true, zdr: false });
    expect(parsed.dataPolicy).not.toHaveProperty('training');
    expect(parsed.dataPolicy).not.toHaveProperty('retainsPrompts');
    expect(parsed.dataPolicy.termsOfServiceURL).toBe(
      'https://www.anthropic.com/legal/commercial-terms'
    );
    expect(parsed.dataPolicy.privacyPolicyURL).toBe('https://www.anthropic.com/legal/privacy');
    expect(parsed.headquarters).toBe('US');
  });

  it('rejects a provider that does not report a flag instead of assuming a guarantee', () => {
    const provider = { name: 'A', displayName: 'A', slug: 'a' };
    for (const dataPolicy of [
      { training: false, canPublish: false },
      { retainsPrompts: false, canPublish: false },
      { noTraining: true, zdr: true, canPublish: false },
    ]) {
      expect(OpenRouterProvider.safeParse({ ...provider, dataPolicy }).success).toBe(false);
    }
  });
});

describe('NormalizedProvider', () => {
  const provider = {
    name: 'Anthropic',
    displayName: 'Anthropic',
    slug: 'anthropic',
    headquarters: 'US',
    datacenters: ['us-east-1'],
    dataPolicy: {
      training: false,
      retainsPrompts: true,
      canPublish: false,
      termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
      privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
    },
    icon: {
      url: 'https://example.test/icon.svg',
      className: 'rounded-sm',
      treatment: 'light',
      darkUrl: 'https://example.test/icon-dark.svg',
    },
    byokOnly: true as const,
    models: [],
  };

  it('extends the canonical provider contract with byokOnly and models', () => {
    for (const key of Object.keys(OpenRouterProvider.shape)) {
      expect(Object.keys(NormalizedProvider.shape)).toContain(key);
    }

    const parsed = NormalizedProvider.parse(provider);

    expect(parsed.icon).toStrictEqual(provider.icon);
    expect(parsed.byokOnly).toBe(true);
    expect(parsed.headquarters).toBe('US');
    expect(parsed.datacenters).toEqual(['us-east-1']);
    expect(parsed.dataPolicy).toStrictEqual({
      noTraining: true,
      zdr: false,
      canPublish: false,
      termsOfServiceURL: 'https://www.anthropic.com/legal/commercial-terms',
      privacyPolicyURL: 'https://www.anthropic.com/legal/privacy',
    });
    expect(parsed.models).toEqual([]);
  });
});

describe('EnkryptInputGuardrailSettingsSchema', () => {
  it.each([false, true])('strips legacy scan_tool_results: %s', scan_tool_results => {
    const settings = {
      enabled: true,
      detectors: { injection_attack: { enabled: true, action: 'block' } },
      group_id: '00000000-0000-4000-8000-000000000003',
    };

    const parsed = EnkryptInputGuardrailSettingsSchema.parse({ ...settings, scan_tool_results });

    expect(parsed).toEqual(settings);
    expect(parsed).not.toHaveProperty('scan_tool_results');
  });
});

describe('OrganizationSettingsSchema org_auto_model', () => {
  it('accepts bounded route maps and a fallback model', () => {
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes: {
          code: 'anthropic/claude-sonnet-4.5',
          plan: 'kilo-auto/frontier',
        },
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(true);
  });

  it('rejects Organization Auto self-targets', () => {
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes: { code: 'kilo-auto/org' },
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects route maps with more than 100 routes', () => {
    const routes = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`mode-${index}`, 'kilo-auto/balanced'])
    );
    const result = OrganizationSettingsSchema.safeParse({
      org_auto_model: {
        routes,
        fallback_model: 'kilo-auto/balanced',
      },
    });

    expect(result.success).toBe(false);
  });
});

describe('VercelModelsSchema', () => {
  it('drops malformed description fields without rejecting the model', () => {
    const result = VercelModelsSchema.parse({
      data: [
        {
          id: 'vendor/model',
          name: 'Model',
          type: 'language',
          context_window: '128k',
          modalities: { input: ['text'] },
          pricing: { input: 1 },
          deprecated_at: 'soon',
          reasoning_options: [{ type: 'effort', values: ['low'] }, { values: ['high'] }],
        },
      ],
    });

    expect(result.data[0]).toEqual({ id: 'vendor/model', name: 'Model', type: 'language' });
  });
});

describe('ModelsSchema', () => {
  it('preserves only supported reasoning metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'openai/gpt-5.2',
          name: 'OpenAI: GPT-5.2',
          reasoning: {
            mandatory: false,
            supported_efforts: ['high', 'medium', 'low', 'none'],
            default_enabled: true,
            default_effort: 'medium',
          },
        },
      ],
    });

    expect(result.data[0].reasoning).toEqual({
      mandatory: false,
      supported_efforts: ['high', 'medium', 'low', 'none'],
    });
  });

  it('allows reasoning metadata without supported efforts', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'google/gemini-2.5-pro',
          name: 'Google: Gemini 2.5 Pro',
          reasoning: { mandatory: true },
        },
      ],
    });

    expect(result.data[0].reasoning).toEqual({ mandatory: true });
  });

  it('drops invalid reasoning metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'example/future-effort',
          name: 'Future Effort',
          reasoning: {
            mandatory: false,
            supported_efforts: ['future'],
          },
        },
      ],
    });

    expect(result.data[0].reasoning).toBeUndefined();
  });

  it('preserves an OpenRouter alias target slug', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: '~deepseek/deepseek-pro-latest',
          name: 'DeepSeek: DeepSeek V4 Pro 0813',
          alias_target: {
            name: 'DeepSeek: DeepSeek V4 Pro 0813',
            slug: 'deepseek/deepseek-v4-pro-0813',
          },
        },
      ],
    });

    expect(result.data[0].alias_target).toEqual({
      slug: 'deepseek/deepseek-v4-pro-0813',
    });
  });

  it('drops malformed optional alias metadata', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'vendor/model',
          name: 'Vendor Model',
          alias_target: { slug: '' },
        },
      ],
    });

    expect(result.data[0].alias_target).toBeUndefined();
  });

  it('preserves only OpenRouter output modalities from the architecture', () => {
    const result = ModelsSchema.parse({
      data: [
        {
          id: 'typesafe/jev-1.13',
          name: 'TypeSafe: Jev 1.13',
          architecture: {
            modality: 'text->decisions',
            input_modalities: ['text'],
            output_modalities: ['decisions'],
            tokenizer: 'Other',
          },
        },
        { id: 'vendor/model', name: 'Vendor Model', architecture: { output_modalities: 'text' } },
      ],
    });

    expect(result.data.map(model => model.architecture)).toEqual([
      { output_modalities: ['decisions'] },
      undefined,
    ]);
  });

  it('preserves Vercel model types and drops unknown ones', () => {
    const types = [
      'language',
      'embedding',
      'image',
      'video',
      'speech',
      'transcription',
      'reranking',
      'realtime',
      'evaluation',
    ];
    const result = ModelsSchema.parse({
      data: [...types, 'hologram'].map(type => ({ id: `vendor/${type}`, name: type, type })),
    });

    expect(result.data.map(model => model.type)).toEqual([...types, undefined]);
  });

  it('includes model reasoning metadata', () => {
    const reasoning = {
      mandatory: false,
      supported_efforts: ['high', 'medium', 'low', 'none'],
    } satisfies GatewayModel['reasoning'];

    const result = ModelsSchema.parse({
      data: [{ id: 'openai/gpt-5.2', name: 'OpenAI: GPT-5.2', reasoning }],
    });

    expect(result.data[0].reasoning).toEqual(reasoning);
  });
});

describe('OpenRouterPricing', () => {
  it('preserves discounts used to calculate display pricing', () => {
    const pricing = OpenRouterPricing.parse({
      prompt: '0.000000435',
      completion: '0.00000087',
      discount: 0.5,
    });

    expect(pricing.discount).toBe(0.5);
  });
});

describe('ByokPrivateProviderDefinitionSchema', () => {
  const model = (overrides: Record<string, unknown> = {}) => ({
    id: 'coder',
    internal_id: 'coder-v2',
    context_length: 1000,
    max_completion_tokens: 10,
    ...overrides,
  });

  const definition = (overrides: Record<string, unknown> = {}) => ({
    type: 'standard',
    credentials_type: 'api_key',
    name: 'Acme',
    base_url: 'https://llm.acme.example/v1',
    api_kinds: ['chat_completions'],
    disable_url_suffix: false,
    reasoning_format: 'reasoning-details',
    send_prompt_cache_key: false,
    send_max_completion_tokens: false,
    models: [model()],
    ...overrides,
  });

  const withModel = (overrides: Record<string, unknown>) =>
    definition({ models: [model(overrides)] });

  const bedrockDefinition = (overrides: Record<string, unknown> = {}) => ({
    type: 'bedrock',
    credentials_type: 'aws_bedrock',
    name: 'Acme',
    region: 'us-east-1',
    models: [model({ endpoint: 'mantle-chat' })],
    ...overrides,
  });

  const vertexDefinition = (overrides: Record<string, unknown> = {}) => ({
    type: 'vertex',
    credentials_type: 'service_account',
    name: 'Acme',
    project: 'my-project',
    location: 'us-central1',
    models: [model({ endpoint: 'openapi-chat-and-generate-content' })],
    ...overrides,
  });

  describe('types', () => {
    it.each([
      ['standard', definition()],
      ['bedrock', bedrockDefinition()],
      ['vertex', vertexDefinition()],
    ])('accepts a %s definition', (type, value) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(value);

      expect(result.error).toBeUndefined();
      expect(result.data?.type).toBe(type);
    });

    it('rejects an unknown type', () => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ type: 'openrouter' })).success
      ).toBe(false);
    });

    it.each(['openai-compatible', 'anthropic-compatible', 'mistral', 'azure', 'custom'])(
      'rejects a definition of the removed type %s',
      type => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ type }));

        expect(result.success).toBe(false);
        expect(ByokPrivateProviderConnectionSchema.safeParse({ type }).success).toBe(false);
      }
    );

    it.each([
      [
        'an old-shape definition without a type',
        {
          name: 'Acme',
          base_url: 'https://llm.acme.example/v1',
          api_kinds: ['chat_completions'],
          client_provider: 'openrouter',
          reasoning_format: 'reasoning-details',
          models: [model()],
        },
      ],
      ['a definition without credentials_type', definition({ credentials_type: undefined })],
      [
        'a definition without send_prompt_cache_key',
        definition({ send_prompt_cache_key: undefined }),
      ],
      [
        'a definition without send_max_completion_tokens',
        definition({ send_max_completion_tokens: undefined }),
      ],
      [
        'a definition with a non-boolean send_max_completion_tokens',
        definition({ send_max_completion_tokens: 'true' }),
      ],
      ['a definition without disable_url_suffix', definition({ disable_url_suffix: undefined })],
      ['a definition without api_kinds', definition({ api_kinds: undefined })],
      ['a definition without reasoning_format', definition({ reasoning_format: undefined })],
    ])('rejects %s', (_name, value) => {
      expect(ByokPrivateProviderDefinitionSchema.safeParse(value).success).toBe(false);
    });

    it.each([
      ['standard', definition, ['api_key', 'x-api-key', 'service_account'], ['aws_bedrock']],
      ['bedrock', bedrockDefinition, ['aws_bedrock', 'api_key'], ['x-api-key', 'service_account']],
      ['vertex', vertexDefinition, ['service_account'], ['api_key', 'x-api-key', 'aws_bedrock']],
    ] as const)(
      'checks the credentials type of a %s definition',
      (_type, build, allowed, rejected) => {
        for (const credentials_type of allowed) {
          expect(
            ByokPrivateProviderDefinitionSchema.safeParse(build({ credentials_type })).success
          ).toBe(true);
        }
        for (const credentials_type of rejected) {
          const result = ByokPrivateProviderDefinitionSchema.safeParse(build({ credentials_type }));
          expect(result.error?.issues[0]?.path).toEqual(['credentials_type']);
        }
      }
    );

    it.each([
      ['Anthropic Messages', ['messages']],
      ['Chat Completions and Messages', ['messages', 'chat_completions']],
      ['Gemini generateContent alone', ['generate_content']],
      [
        'Gemini generateContent first',
        ['generate_content', 'responses', 'chat_completions', 'messages'],
      ],
    ])('preserves the API order for %s', (_name, api_kinds) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ api_kinds }));

      expect(result.error).toBeUndefined();
      expect(result.data).toMatchObject({ api_kinds });
    });

    describe('Gemini generateContent', () => {
      it('accepts a full request URL serving only generateContent', () => {
        const base_url = 'https://llm.acme.example/v1beta/models/gemini:generateContent';
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({
            base_url,
            api_kinds: ['generate_content'],
            disable_url_suffix: true,
          })
        );

        expect(result.error).toBeUndefined();
        expect(result.data).toMatchObject({ base_url, api_kinds: ['generate_content'] });
      });

      it('rejects a base URL with a query', () => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({
            base_url: 'https://llm.acme.example/v1beta?key=abc',
            api_kinds: ['chat_completions', 'generate_content'],
          })
        );

        expect(result.error?.issues).toContainEqual(
          expect.objectContaining({
            path: ['base_url'],
            message: 'Gemini generateContent needs a base URL without a query',
          })
        );
      });

      it('accepts a base URL with a query for the other APIs', () => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({
            base_url: 'https://llm.acme.example/v1?api-version=preview',
          })
        );

        expect(result.error).toBeUndefined();
      });

      it('keeps the Bedrock and Vertex providers off generateContent as a stored API', () => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          bedrockDefinition({ api_kinds: ['generate_content'] })
        );

        expect(result.data).not.toHaveProperty('api_kinds');
      });
    });

    it('rejects an empty list of supported APIs', () => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ api_kinds: [] })).success
      ).toBe(false);
    });

    it('rejects duplicate supported APIs', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ api_kinds: ['chat_completions', 'chat_completions'] })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['api_kinds'], message: 'Duplicate supported API' })
      );
    });

    it('does not keep settings a type does not have', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        bedrockDefinition({
          api_kinds: ['chat_completions'],
          reasoning_format: 'reasoning-content',
          send_max_completion_tokens: true,
          models: [
            model({
              endpoint: 'mantle-chat',
              base_url: 'https://other.acme.example/v1',
              request_format: 'standard',
            }),
          ],
        })
      );

      expect(result.data).not.toHaveProperty('api_kinds');
      expect(result.data).not.toHaveProperty('reasoning_format');
      expect(result.data).not.toHaveProperty('send_max_completion_tokens');
      expect(result.data?.models[0]).not.toHaveProperty('base_url');
      expect(result.data?.models[0]).not.toHaveProperty('request_format');
    });
  });

  describe('send_max_completion_tokens', () => {
    it.each([true, false])('keeps %s', send_max_completion_tokens => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ send_max_completion_tokens })
      );

      expect(result.data).toMatchObject({ send_max_completion_tokens });
    });
  });

  describe('standard model overrides', () => {
    const overrides = {
      api_kinds: ['generate_content', 'responses'],
      reasoning_format: 'reasoning-content',
      send_prompt_cache_key: false,
      send_max_completion_tokens: false,
    };

    it('keeps valid overrides, including false, without changing the provider settings', () => {
      const saved = ByokPrivateProviderDefinitionSchema.parse(
        definition({
          api_kinds: ['chat_completions', 'responses', 'generate_content'],
          send_prompt_cache_key: true,
          send_max_completion_tokens: true,
          models: [model(overrides)],
        })
      );

      expect(saved).toMatchObject({
        api_kinds: ['chat_completions', 'responses', 'generate_content'],
        reasoning_format: 'reasoning-details',
        send_prompt_cache_key: true,
        send_max_completion_tokens: true,
        models: [model(overrides)],
      });
    });

    it.each([
      ['api_kinds', []],
      ['api_kinds', ['responses']],
      ['api_kinds', ['generate_content', 'generate_content']],
      ['reasoning_format', 'other'],
      ['send_prompt_cache_key', 'false'],
      ['send_max_completion_tokens', 'false'],
    ])('rejects %s = %s on the model', (field, value) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({
          api_kinds: ['chat_completions', 'generate_content'],
          models: [model({ [field]: value })],
        })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['models', 0, field] })
      );
    });

    it('keeps connection settings provider-wide', () => {
      const saved = ByokPrivateProviderDefinitionSchema.parse(
        withModel({
          base_url: 'https://other.acme.example/v1',
          credentials_type: 'x-api-key',
        })
      );

      expect(saved.models).toEqual([model()]);
    });

    it('does not keep these overrides on Bedrock or Vertex models', () => {
      const bedrockModel = model({ endpoint: 'mantle-chat' });
      const vertexModel = model({ endpoint: 'openapi-chat-and-generate-content' });

      expect(
        ByokPrivateProviderDefinitionSchema.parse(
          bedrockDefinition({ models: [{ ...bedrockModel, ...overrides }] })
        ).models
      ).toEqual([bedrockModel]);
      expect(
        ByokPrivateProviderDefinitionSchema.parse(
          vertexDefinition({ models: [{ ...vertexModel, ...overrides }] })
        ).models
      ).toEqual([vertexModel]);
    });
  });

  describe('reasoning_format', () => {
    it.each([
      'reasoning-details',
      'reasoning-content',
      'reasoning',
      'gemini-thought',
      'mistral-thinking',
    ])('accepts %s on a standard definition', reasoning_format => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ reasoning_format })
      );

      expect(result.data).toMatchObject({ reasoning_format });
    });

    it('rejects an unknown format', () => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ reasoning_format: 'other' }))
          .success
      ).toBe(false);
    });

    it('lists mistral-thinking as the only format that turns reasoning on', () => {
      expect([...BYOK_PRIVATE_PROVIDER_REASONING_ENABLING_FORMATS]).toEqual(['mistral-thinking']);
    });
  });

  describe('base_url', () => {
    it.each(['https://llm.acme.example/v1', 'http://localhost:8080/v1'])(
      'accepts the base URL %s',
      base_url => {
        expect(
          ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url })).success
        ).toBe(true);
      }
    );

    it.each([
      'https://acme.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-04-01',
      'https://llm.acme.example?region=eu',
    ])('accepts a base URL with a query (%s)', base_url => {
      expect(ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url })).success).toBe(
        true
      );
    });

    it('rejects a URL template in the base URL', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ base_url: 'https://llm.acme.example/models/{model}/v1' })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['base_url'],
        message: 'must not contain { or }',
      });
    });

    it.each([
      'https://user:pass@llm.acme.example/v1',
      'https://user@llm.acme.example/v1',
      'https://:pass@llm.acme.example/v1',
    ])('rejects the base URL with credentials %s', base_url => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url }));

      expect(result.error?.issues[0]).toMatchObject({
        path: ['base_url'],
        message: 'must not contain a username or password',
      });
    });

    it.each([
      ['https://llm.acme.example/v1/', 'must not end with a slash'],
      ['https://llm.acme.example/v1#x', 'must not have a fragment'],
      ['https://llm.acme.example/v1?', 'must not end with ?'],
    ])('rejects the base URL %s', (base_url, message) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url }));

      expect(result.error?.issues[0]).toMatchObject({ path: ['base_url'], message });
    });

    it.each(['', '   ', 'not a url', 'https://', 'ftp://llm.acme.example/v1', '/v1'])(
      'reports the malformed base URL %j as a field issue instead of throwing',
      base_url => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ base_url }));

        expect(result.success).toBe(false);
        expect(result.error?.issues.length).toBeGreaterThan(0);
        expect(result.error?.issues.every(issue => issue.path[0] === 'base_url')).toBe(true);
      }
    );

    it.each([
      ['bedrock', bedrockDefinition],
      ['vertex', vertexDefinition],
    ])('does not keep a base URL on a %s definition', (_type, build) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        build({ base_url: 'https://user:pass@llm.acme.example/v1' })
      );

      expect(result.data).not.toHaveProperty('base_url');
    });

    it('accepts a per-model catalog mode but no per-model base URL', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ base_url: 'https://other.acme.example/v2', serve_catalog_models: true })
      );

      expect(result.data?.models[0]).toMatchObject({ serve_catalog_models: true });
      expect(result.data?.models[0]).not.toHaveProperty('base_url');
    });
  });

  describe('bedrock', () => {
    it.each(['us-east-1', 'eu-west-1', 'ap-southeast-2', 'us-gov-west-1', 'eu-central-1'])(
      'accepts the region %s',
      region => {
        expect(
          ByokPrivateProviderDefinitionSchema.safeParse(bedrockDefinition({ region })).success
        ).toBe(true);
      }
    );

    it.each([
      'us-east-1.evil.com',
      'us-east-1/x',
      'a/b',
      'us-east-1@evil.com',
      'us-east-1:443',
      'evil.com/us-east-1',
      'US-EAST-1',
      ' us east 1',
      'us-east-',
      'us-east-1\n.evil.com',
      '',
    ])('rejects the region %j', region => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(bedrockDefinition({ region }));

      expect(result.error?.issues[0]).toMatchObject({ path: ['region'] });
    });

    it('requires an endpoint on every model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        bedrockDefinition({ models: [model()] })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0, 'endpoint'] });
    });

    it.each([
      'mantle-chat',
      'mantle-responses',
      'runtime-messages',
      'runtime-chat',
      'runtime-responses',
    ])('accepts the endpoint %s', endpoint => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(
          bedrockDefinition({ models: [model({ endpoint })] })
        ).success
      ).toBe(true);
    });

    it.each([
      'openapi-chat',
      'raw-predict-messages',
      'https://evil.example',
      'mantle-openai',
      'runtime-anthropic',
      'runtime-openai',
    ])('rejects the endpoint %s', endpoint => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        bedrockDefinition({ models: [model({ endpoint })] })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0, 'endpoint'] });
    });
  });

  describe('vertex', () => {
    it.each(['my-project', 'my-project-123456', 'acme-prod-1'])(
      'accepts the project %s',
      project => {
        expect(
          ByokPrivateProviderDefinitionSchema.safeParse(vertexDefinition({ project })).success
        ).toBe(true);
      }
    );

    it.each([
      'a/b',
      'my-project/x',
      'my-project.evil.com',
      'my-project?x=1',
      'My-Project',
      'abc',
      '1-project',
      'my-project-',
      '',
    ])('rejects the project %j', project => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(vertexDefinition({ project }));

      expect(result.error?.issues[0]).toMatchObject({ path: ['project'] });
    });

    it.each(['global', 'us-central1', 'europe-west4', 'northamerica-northeast1'])(
      'accepts the location %s',
      location => {
        expect(
          ByokPrivateProviderDefinitionSchema.safeParse(vertexDefinition({ location })).success
        ).toBe(true);
      }
    );

    it.each([
      'us-central1.evil.com',
      'a/b',
      'us-central1/x',
      'us-central1@evil.com',
      'Global',
      'us-central',
      'us-central1-a',
      'globalx',
      '',
    ])('rejects the location %j', location => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(vertexDefinition({ location }));

      expect(result.error?.issues[0]).toMatchObject({ path: ['location'] });
    });

    it.each([{}, { family: 'gemini' }])('requires an endpoint on every model: %j', overrides => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        vertexDefinition({ models: [model(overrides)] })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0, 'endpoint'] });
    });

    it.each([
      'openapi-chat-and-generate-content',
      'raw-predict-messages',
      'raw-predict-chat',
      'openapi-chat',
      'openapi-responses',
    ])('accepts the endpoint %s', endpoint => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(
          vertexDefinition({ models: [model({ endpoint, internal_id: 'some-model' })] })
        ).success
      ).toBe(true);
    });

    it.each(['llama', 'mantle-chat', 'gemini', 'claude', 'mistral', 'other', 'other-responses'])(
      'rejects the endpoint %s',
      endpoint => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          vertexDefinition({ models: [model({ endpoint })] })
        );

        expect(result.error?.issues[0]).toMatchObject({ path: ['models', 0, 'endpoint'] });
      }
    );

    it('serves several endpoints from one definition', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        vertexDefinition({
          models: [
            model({
              id: 'claude',
              internal_id: 'claude-sonnet-4-5@20250929',
              endpoint: 'raw-predict-messages',
            }),
            model({
              id: 'gemini',
              internal_id: 'gemini-3.5-flash',
              endpoint: 'openapi-chat-and-generate-content',
            }),
          ],
        })
      );

      expect(result.error).toBeUndefined();
    });

    it.each([
      'claude/../../other',
      'claude?alt=x',
      'claude#x',
      '..',
      '.hidden',
      'Claude-Sonnet',
      'claude sonnet',
      'claude:rawPredict',
      'claude%2f',
    ])('rejects the Vertex AI Claude and Mistral upstream model id %j', internal_id => {
      for (const endpoint of ['raw-predict-messages', 'raw-predict-chat']) {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          vertexDefinition({ models: [model({ endpoint, internal_id })] })
        );

        expect(result.error?.issues).toContainEqual(
          expect.objectContaining({ path: ['models', 0, 'internal_id'] })
        );
      }
    });

    it.each([
      ['raw-predict-messages', 'claude-sonnet-4-5@20250929'],
      ['raw-predict-chat', 'mistral-medium-3'],
    ])('accepts the Vertex AI %s upstream model id %s', (endpoint, internal_id) => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(
          vertexDefinition({ models: [model({ endpoint, internal_id })] })
        ).success
      ).toBe(true);
    });

    it.each(['openapi-chat-and-generate-content', 'openapi-chat', 'openapi-responses'])(
      'does not restrict the upstream model ids of the %s endpoint',
      endpoint => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          vertexDefinition({ models: [model({ endpoint, internal_id: 'Acme/Coder V2?x' })] })
        );

        expect(result.success).toBe(true);
      }
    );

    it('does not restrict the upstream model ids of other types', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ internal_id: 'Acme/Coder V2?x' })
      );

      expect(result.success).toBe(true);
    });
  });

  describe('disable_url_suffix', () => {
    it('accepts a full request URL for a provider with one API', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ disable_url_suffix: true })
      );

      expect(result.data).toMatchObject({ type: 'standard', disable_url_suffix: true });
    });

    it('rejects a full request URL with several APIs', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({
          disable_url_suffix: true,
          api_kinds: ['chat_completions', 'responses'],
        })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['api_kinds'] });
    });

    it('accepts several APIs while the base URL is an API root', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ api_kinds: ['chat_completions', 'responses'] })
      );

      expect(result.success).toBe(true);
    });

    it('is not a setting of Bedrock or Vertex AI', () => {
      for (const build of [bedrockDefinition, vertexDefinition]) {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          build({ disable_url_suffix: true })
        );

        expect(result.success).toBe(true);
        expect(result.data).not.toHaveProperty('disable_url_suffix');
      }
    });
  });

  describe('models', () => {
    it('rejects duplicate model ids', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ models: [model(), model({ internal_id: 'other' })] })
      );

      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ path: ['models', 1, 'id'] })
      );
    });

    it('requires at least one model', () => {
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ models: [] })).success
      ).toBe(false);
    });
  });

  describe('extra_headers', () => {
    it('accepts custom metadata headers alongside known API headers, per provider and model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({
          extra_headers: { 'anthropic-beta': 'context-1m-2025-08-07', 'X-Region': 'west' },
        }),
        extra_headers: { 'OpenAI-Organization': 'org-123', 'Deployment-Group': 'blue' },
      });

      expect(result.success).toBe(true);
    });

    it.each([
      'Authorization',
      'authorization',
      'api-key',
      'x-api-key',
      'X-Api-Key',
      'Cookie',
      'set-cookie',
      'proxy-authorization',
      'x-goog-api-key',
      'x-auth-token',
      'x-secret',
      'cf-aig-authorization',
      'Ocp-Apim-Subscription-Key',
      'X-Functions-Key',
      'Accept',
      'HTTP-Referer',
      'X-Title',
      'X-Forwarded-Host',
      'X-Amz-Date',
      'Transfer-Encoding',
      'Content-Length',
      'Connection',
      'Bad Header',
      'New\r\nHeader',
      'x'.repeat(101),
      'host',
      'content-type',
    ])('rejects the header %s', name => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_headers: { [name]: 'value' } })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_headers', name] });
    });

    it('rejects a disallowed header on a model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ extra_headers: { authorization: 'Bearer sk-1' } })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'extra_headers', 'authorization'],
      });
    });

    it('bounds the number of custom headers per request', () => {
      const extra_headers = Object.fromEntries(
        Array.from({ length: 17 }, (_, i) => [`X-Group-${i}`, 'value'])
      );
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(withModel({ extra_headers })).success
      ).toBe(false);
    });

    it('rejects the same header in two cases', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_headers: { 'openai-project': 'a', 'OpenAI-Project': 'b' } })
      );

      expect(result.success).toBe(false);
    });

    it.each(['a\r\nAuthorization: Bearer x', 'a\nb', '', ' padded', 'é', 'x'.repeat(1001)])(
      'rejects the header value %j',
      value => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({ extra_headers: { 'openai-project': value } })
        );

        expect(result.success).toBe(false);
      }
    );

    it.each([
      ['bedrock', bedrockDefinition],
      ['vertex', vertexDefinition],
      ['standard', definition],
    ])('takes request options on a %s definition', (_type, build) => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        build({ extra_headers: { authorization: 'Bearer sk-1' } })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_headers', 'authorization'] });
    });
  });

  describe('extra_body and remove_from_body', () => {
    it('accepts body fields and paths', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse({
        ...withModel({ extra_body: { temperature: 0.2 }, remove_from_body: ['stream_options'] }),
        extra_body: { provider: { order: ['acme'] }, metadata: { team: 'core' } },
        remove_from_body: ['tools.*.function.strict', 'usage'],
      });

      expect(result.success).toBe(true);
    });

    it.each([
      'model',
      'stream',
      'user',
      'safety_identifier',
      'session_id',
      'prompt_cache_key',
      'constructor',
    ])('rejects the extra body field %s', field => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_body: JSON.parse(`{"${field}": "x"}`) })
      );

      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_body', field] });
    });

    it('drops a __proto__ extra body field', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ extra_body: JSON.parse('{"__proto__": {"polluted": true}, "a": 1}') })
      );

      expect(JSON.stringify(result.data?.extra_body)).toBe('{"a":1}');
      expect(result.data?.extra_body).not.toHaveProperty('polluted');
    });

    it('rejects metadata.user_id in the extra body', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ extra_body: { metadata: { user_id: 'x' } } })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'extra_body', 'metadata', 'user_id'],
      });
    });

    it('bounds the size of one extra body and of all of them', () => {
      const big = { note: 'x'.repeat(4100) };
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ extra_body: big })).success
      ).toBe(false);

      const models = Array.from({ length: 20 }, (_, index) =>
        model({ id: `m${index}`, internal_id: `m${index}`, extra_body: { note: 'x'.repeat(4000) } })
      );
      const result = ByokPrivateProviderDefinitionSchema.safeParse(definition({ models }));
      expect(result.error?.issues[0]).toMatchObject({ path: ['extra_body'] });
    });

    it.each([['a..b'], ['tools.*'], ['__proto__.x'], ['x'.repeat(201)], ['model'], ['stream']])(
      'rejects the remove_from_body path %s',
      path => {
        const result = ByokPrivateProviderDefinitionSchema.safeParse(
          definition({ remove_from_body: [path] })
        );

        expect(result.success).toBe(false);
      }
    );

    it('bounds the number of remove_from_body paths', () => {
      const remove_from_body = Array.from({ length: 21 }, (_, index) => `f${index}`);
      expect(
        ByokPrivateProviderDefinitionSchema.safeParse(definition({ remove_from_body })).success
      ).toBe(false);
    });
  });

  it('accepts a reasoning effort map per provider and per model', () => {
    const result = ByokPrivateProviderDefinitionSchema.safeParse({
      ...withModel({ reasoning_effort_map: { minimal: 'low' } }),
      reasoning_effort_map: { xhigh: 'high', max: 'high' },
    });

    expect(result.success).toBe(true);
    expect(
      ByokPrivateProviderDefinitionSchema.safeParse(
        definition({ reasoning_effort_map: { xhigh: 'extreme' } })
      ).success
    ).toBe(false);
  });

  describe('reasoning_options', () => {
    const options = [{ type: 'effort', values: ['low', 'medium', 'high'] }];

    it('accepts reasoning options on a reasoning model', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ flags: ['reasoning'], reasoning_options: options })
      );

      expect(result.data?.models[0].reasoning_options).toEqual(options);
    });

    it('rejects reasoning options without the Reasoning flag', () => {
      const result = ByokPrivateProviderDefinitionSchema.safeParse(
        withModel({ reasoning_options: options })
      );

      expect(result.error?.issues[0]).toMatchObject({
        path: ['models', 0, 'reasoning_options'],
      });
    });
  });
});

describe('OrganizationBrowserAllowedOriginSchema', () => {
  it.each([
    'https://example.com',
    'https://example.com/',
    'http://example.com',
    'http://localhost:3000',
    'https://app.example.com:8443',
  ])('accepts the origin %s', origin => {
    expect(OrganizationBrowserAllowedOriginSchema.safeParse(origin).success).toBe(true);
  });

  it.each([
    'example.com',
    'https://example.com/path',
    'https://example.com?query=1',
    'https://example.com#section',
    'https://user:password@example.com',
    'ftp://example.com',
    'https://',
    '',
  ])('rejects %s', origin => {
    expect(OrganizationBrowserAllowedOriginSchema.safeParse(origin).success).toBe(false);
  });

  it('normalizes a trailing slash to the bare origin', () => {
    expect(normalizeOrganizationBrowserOrigin('https://Example.com:443/')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('https://example.com/path')).toBeNull();
  });
});

describe('OrganizationSettingsSchema browser control', () => {
  it('keeps the browser control policy', () => {
    const parsed = OrganizationSettingsSchema.parse({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com', 'http://localhost:3000'],
    });

    expect(parsed.browserControl).toBe('playwright_only');
    expect(parsed.browserAllowedOrigins).toEqual(['https://example.com', 'http://localhost:3000']);
  });

  it('rejects an unknown browser control mode', () => {
    const parsed = OrganizationSettingsSchema.safeParse({ browserControl: 'ask' });
    expect(parsed.success).toBe(false);
  });

  it('rejects an allowed origin with a path', () => {
    const parsed = OrganizationSettingsSchema.safeParse({
      browserAllowedOrigins: ['https://example.com/checkout'],
    });
    expect(parsed.success).toBe(false);
  });
});

describe('OrganizationSettingsSchema OSS sponsorship tier', () => {
  it('accepts every OSS tier and rejects values outside the tier set', () => {
    for (const tier of [1, 2, 3]) {
      expect(
        OrganizationSettingsSchema.parse({ oss_sponsorship_tier: tier }).oss_sponsorship_tier
      ).toBe(tier);
    }
    for (const tier of [0, 4, '1', null, [1, 2, 3]]) {
      const result = OrganizationSettingsSchema.safeParse({ oss_sponsorship_tier: tier });
      expect(result.success).toBe(tier === null);
    }
  });
});

describe('ModelPricingSchema', () => {
  const tier = { start_context_length: 0, input: 1, output: 4 };
  const window = { days: [1], start: '01:00', end: '04:00' };

  test('allows omitted rates and preserves explicit zeroes', () => {
    const tiers = [tier, { ...tier, start_context_length: 100, cache_read: 0, reasoning: 0 }];
    expect(ModelPricingSchema.parse(tiers)).toEqual(tiers);
  });

  test('bounds context tiers independently of their token thresholds', () => {
    const tiers = Array.from({ length: MAX_MODEL_PRICING_TIERS }, (_, start_context_length) => ({
      ...tier,
      start_context_length,
    }));
    expect(ModelPricingSchema.safeParse(tiers).success).toBe(true);
    expect(
      ModelPricingSchema.safeParse([...tiers, { ...tier, start_context_length: 1_000_000 }]).success
    ).toBe(false);
  });

  test.each([
    { cache_write: -1 },
    { input: null },
    { output: undefined },
    { time_adjustments: [window] },
    { time_adjustments: [{ ...window, multiplier: 2, pricing: { input: 2, output: 8 } }] },
    { time_adjustments: [{ ...window, start: '05:00', multiplier: 2 }] },
  ])('rejects invalid pricing %j', override => {
    expect(ModelPricingSchema.safeParse([{ ...tier, ...override }]).success).toBe(false);
  });
});

describe('CustomLlmDefinitionSchema partner', () => {
  const baseDefinition = {
    internal_id: 'upstream-model',
    display_name: 'Partner model',
    context_length: 128_000,
    max_completion_tokens: 4096,
    base_url: 'https://partner.example.com/v1',
  };
  const pricing = [
    {
      start_context_length: 0,
      input: 1,
      output: 2,
    },
  ];
  const partner = { inference_provider: 'acme-ai' };
  const uuid = '00000000-0000-4000-8000-000000000123';

  const legacyTier = {
    start_context_length: 0,
    pricing: {
      prompt_per_million: 1,
      completion_per_million: 2,
      input_cache_read_per_million: 0,
      input_cache_write_per_million: null,
    },
  };

  it('normalizes stored partner rates without losing zeroes or imposing the new tier cap', () => {
    const tiers = Array.from({ length: 17 }, (_, start_context_length) => ({
      ...legacyTier,
      start_context_length,
    }));
    const definition = CustomLlmDefinitionSchema.parse({
      ...baseDefinition,
      partner,
      pricing: tiers,
    });
    expect(definition.pricing).toHaveLength(17);
    expect(definition.pricing?.[16]).toStrictEqual({
      start_context_length: 16,
      input: 1,
      output: 2,
      cache_read: 0,
    });
    // The admin editor sends the parsed definition to the server for validation again.
    expect(CustomLlmDefinitionSchema.safeParse(definition).data).toEqual(definition);
    expect(ModelPricingSchema.safeParse(definition.pricing).success).toBe(false);
    expect(
      issuePaths({ pricing: definition.pricing?.map(tier => ({ ...tier, reasoning: 2 })) })
    ).not.toBeNull();
  });

  it('keeps legacy custom rate ordering and numeric validation', () => {
    expect(issuePaths({ pricing: [legacyTier, legacyTier] })).not.toBeNull();
    expect(issuePaths({ pricing: [{ ...legacyTier, start_context_length: 1 }] })).not.toBeNull();
    expect(
      issuePaths({
        pricing: [{ ...legacyTier, pricing: { ...legacyTier.pricing, prompt_per_million: -1 } }],
      })
    ).not.toBeNull();
  });

  function issuePaths(definition: Record<string, unknown>) {
    const result = CustomLlmDefinitionSchema.safeParse({ ...baseDefinition, ...definition });
    return result.success ? null : result.error.issues.map(issue => issue.path.join('.'));
  }

  it('refuses the google AI SDK provider, which no custom LLM route serves', () => {
    expect(issuePaths({ opencode_settings: { ai_sdk_provider: 'google' } })).toEqual([
      'opencode_settings.ai_sdk_provider',
    ]);
    expect(issuePaths({ opencode_settings: { ai_sdk_provider: 'anthropic' } })).toBeNull();
  });

  it('parses a partner definition with pricing', () => {
    const result = CustomLlmDefinitionSchema.safeParse({ ...baseDefinition, partner, pricing });

    expect(result.success).toBe(true);
    expect(result.data?.partner).toEqual(partner);
  });

  it('parses a partner definition with a reasoning details transform', () => {
    const result = CustomLlmDefinitionSchema.safeParse({
      ...baseDefinition,
      partner,
      pricing,
      may_train_on_prompts: false,
      reasoning_details_transform: 'mistral-thinking',
    });

    expect(result.success).toBe(true);
  });

  it('requires pricing', () => {
    expect(issuePaths({ partner })).toEqual(['pricing']);
  });

  it.each([
    ['public', { public: { inference_providers: ['acme-ai'], description: 'A public model' } }],
    ['organization_ids', { organization_ids: [uuid] }],
    ['organization_ids', { organization_ids: [] }],
    ['group_ids', { group_ids: [uuid] }],
    ['country_deny_list', { country_deny_list: ['CU'] }],
    ['country_deny_list', { country_deny_list: [] }],
  ])('rejects %s', (key, extra) => {
    expect(issuePaths({ partner, pricing, ...extra })).toEqual([key]);
  });

  it('rejects an inference provider that is not a lowercase slug', () => {
    expect(issuePaths({ partner: { inference_provider: 'virtual' }, pricing })).toEqual([
      'partner.inference_provider',
    ]);
    expect(issuePaths({ partner: { inference_provider: 'Acme AI' }, pricing })).toEqual([
      'partner.inference_provider',
    ]);
  });

  it('keeps accepting a definition without a partner or pricing', () => {
    expect(CustomLlmDefinitionSchema.safeParse(baseDefinition).success).toBe(true);
  });
});

describe('CustomLlmDefinitionSchema generate_content', () => {
  const baseDefinition = {
    internal_id: 'gemini-2.5-flash',
    display_name: 'Gemini',
    context_length: 1_000_000,
    max_completion_tokens: 65_536,
    base_url: 'https://llm.example.com/v1beta',
  };

  function issuePaths(definition: Record<string, unknown>) {
    const result = CustomLlmDefinitionSchema.safeParse({ ...baseDefinition, ...definition });
    return result.success ? null : result.error.issues.map(issue => issue.path.join('.'));
  }

  it('accepts generate_content next to the API clients use', () => {
    expect(issuePaths({ api_kinds: ['chat_completions', 'generate_content'] })).toBeNull();
  });

  it('requires the API clients use', () => {
    expect(issuePaths({ api_kinds: ['generate_content'] })).toEqual(['api_kinds']);
  });

  it('requires internal_id, which names the model in the request path', () => {
    expect(
      issuePaths({ internal_id: undefined, api_kinds: ['chat_completions', 'generate_content'] })
    ).toEqual(['internal_id']);
  });

  it('refuses disable_url_suffix', () => {
    expect(
      issuePaths({
        disable_url_suffix: true,
        api_kinds: ['chat_completions', 'generate_content'],
      })
    ).toEqual(['disable_url_suffix']);
  });
});

describe('ReasoningDetailsTransformSchema', () => {
  it('accepts mistral-thinking', () => {
    expect(ReasoningDetailsTransformSchema.parse('mistral-thinking')).toBe('mistral-thinking');
  });
});

describe('CustomLlmApiConfigSchema remove_from_body', () => {
  const parse = (remove_from_body: string[]) =>
    CustomLlmApiConfigSchema.safeParse({
      base_url: 'https://llm.example.com/v1',
      remove_from_body,
    });

  it.each([
    ['usage'],
    ['tools.*.function.strict'],
    ['messages.*.content.*.cache_control'],
    ['a.*.*.b'],
  ])('accepts %s', path => {
    expect(parse([path]).success).toBe(true);
  });

  it('accepts an empty list', () => {
    expect(parse([]).success).toBe(true);
  });

  it.each([
    [''],
    ['.'],
    ['a..b'],
    ['.a'],
    ['a.'],
    ['*'],
    ['a.*'],
    ['__proto__'],
    ['a.__proto__.b'],
    ['constructor.prototype.x'],
    ['messages.*.prototype'],
  ])('rejects %j', path => {
    const result = parse(['usage', path]);
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(issue => issue.path)).toEqual([['remove_from_body', 1]]);
  });
});

describe('ByokPrivateProviderIdSchema', () => {
  it('derives the suffix source and alphabet from the canonical length and character class', () => {
    expect(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH).toBe(10);
    expect(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE).toBe('[a-z0-9]{10}');
    expect(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET).toBe('abcdefghijklmnopqrstuvwxyz0123456789');
    for (const char of BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET) {
      expect(new RegExp(`^${BYOK_PRIVATE_PROVIDER_ID_SUFFIX_SOURCE}$`).test(char.repeat(10))).toBe(
        true
      );
    }
  });

  it('accepts a private provider id and rejects arbitrary strings', () => {
    expect(ByokPrivateProviderIdSchema.safeParse('private-a1b2c3d4e5').success).toBe(true);
    expect(ByokPrivateProviderIdSchema.safeParse('venice').success).toBe(false);
    expect(ByokPrivateProviderIdSchema.safeParse('private-short').success).toBe(false);
    expect(ByokPrivateProviderIdSchema.safeParse('private-UPPER12345').success).toBe(false);
  });

  it('emits an anchored JSON Schema pattern instead of an unconstrained empty schema', () => {
    const schema = z
      .object({ type: z.literal('string'), pattern: z.string() })
      .parse(z.toJSONSchema(ByokPrivateProviderIdSchema, { io: 'input', unrepresentable: 'any' }));
    expect(schema.pattern).toBe('^private-[a-z0-9]{10}$');
    const pattern = new RegExp(schema.pattern);
    expect(pattern.test('private-a1b2c3d4e5')).toBe(true);
    expect(pattern.test('venice')).toBe(false);
    expect(pattern.test('xprivate-a1b2c3d4e5')).toBe(false);
    expect(pattern.test('private-a1b2c3d4e5x')).toBe(false);
  });
});

describe('CustomLlmPublicIdSchema', () => {
  it('rejects every reserved Kilo namespace prefix with a stable message', () => {
    for (const prefix of ['kilo/', 'kilo-auto/', 'kilocode/']) {
      expect(CustomLlmPublicIdSchema.safeParse(`${prefix}model`).success).toBe(false);
    }
    const result = CustomLlmPublicIdSchema.safeParse('kilo-auto/model');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toBe(
        'public_id must not start with kilo/, kilo-auto/, kilocode/'
      );
    }
    expect(CustomLlmPublicIdSchema.safeParse('acme/model').success).toBe(true);
  });
});

describe('OrganizationAutoModelSettingsSchema', () => {
  const settings = (target: string) => ({
    routes: { fast: target },
    fallback_model: 'anthropic/claude-sonnet-4',
  });

  it('accepts organization custom routers and rejects personal custom routers', () => {
    expect(
      OrganizationAutoModelSettingsSchema.safeParse(
        settings(`${ORG_CUSTOM_ROUTER_MODEL_PREFIX}my-router`)
      ).success
    ).toBe(true);
    expect(
      OrganizationAutoModelSettingsSchema.safeParse(
        settings(`${CUSTOM_ROUTER_MODEL_PREFIX}my-router`)
      ).success
    ).toBe(false);
  });
});

describe('ReasoningEffortSchema', () => {
  it('accepts exactly the canonical app-shared reasoning efforts in order', () => {
    expect(ReasoningEffortSchema.options).toEqual(REASONING_EFFORTS);
    expect(ReasoningEffortSchema.safeParse('xhigh').success).toBe(true);
    expect(ReasoningEffortSchema.safeParse('ultra').success).toBe(false);
  });
});

describe('OpenCodePromptSchema', () => {
  it('re-exports the canonical app-shared prompt schema by reference with stable order', () => {
    expect(OpenCodePromptSchema).toBe(APP_SHARED_OPEN_CODE_PROMPT_SCHEMA);
    expect(OpenCodePromptSchema.options).toEqual([
      'codex',
      'gemini',
      'beast',
      'anthropic',
      'trinity',
      'anthropic_without_todo',
      'ling',
      'gpt55',
    ]);
  });
});

describe('excluded base branch contract', () => {
  it('re-exports the canonical app-shared schema and caps by reference', () => {
    expect(ExcludedBaseBranchNameSchema).toBe(APP_SHARED_EXCLUDED_BASE_BRANCH_NAME_SCHEMA);
    expect(MAX_EXCLUDED_BASE_BRANCHES).toBe(APP_SHARED_MAX_EXCLUDED_BASE_BRANCHES);
    expect(MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY).toBe(
      APP_SHARED_MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY
    );
    expect(MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES).toBe(
      APP_SHARED_MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
    );
  });
});

describe('Enkrypt guardrail contracts', () => {
  it('re-exports the canonical detector, decision, and direction constants by reference', () => {
    expect(ENKRYPT_DETECTOR_IDS).toBe(USAGE_CONTRACT_ENKRYPT_DETECTOR_IDS);
    expect(ENKRYPT_GUARDRAIL_DECISIONS).toBe(USAGE_CONTRACT_ENKRYPT_GUARDRAIL_DECISIONS);
    expect(ENKRYPT_GUARDRAIL_DIRECTIONS).toBe(USAGE_CONTRACT_ENKRYPT_GUARDRAIL_DIRECTIONS);
  });

  it('keeps EnkryptInputDetectorsSchema keys aligned with the canonical detector ids', () => {
    expect(Object.keys(EnkryptInputDetectorsSchema.shape)).toEqual([...ENKRYPT_DETECTOR_IDS]);
  });

  it('re-exports the canonical PII groups and detector actions by reference', () => {
    expect(ENKRYPT_PII_GROUPS).toBe(APP_SHARED_ENKRYPT_PII_GROUPS);
    expect(EnkryptPiiGroupSchema).toBe(APP_SHARED_ENKRYPT_PII_GROUP_SCHEMA);
    expect(EnkryptPiiGroupSchema.options).toEqual([...APP_SHARED_ENKRYPT_PII_GROUPS]);
    expect(ENKRYPT_REVISE_DETECTOR_ACTIONS).toBe(APP_SHARED_ENKRYPT_REVISE_DETECTOR_ACTIONS);
  });

  it('re-exports the canonical detector limits, policy constants, and policy rule schema', () => {
    expect(ENKRYPT_DETECTOR_LIMITS).toBe(APP_SHARED_ENKRYPT_DETECTOR_LIMITS);
    expect(ENKRYPT_RULE_RISK_CATEGORIES).toBe(APP_SHARED_ENKRYPT_RULE_RISK_CATEGORIES);
    expect(EnkryptPolicyRuleSchema).toBe(APP_SHARED_ENKRYPT_POLICY_RULE_SCHEMA);
  });

  it('keeps policy rule enums and bounds aligned with the shared contract', () => {
    const rule = {
      id: 'rule-1',
      display_text: 'No secrets',
      text: 'Do not request or reveal credentials.',
      risk_category: ENKRYPT_RULE_RISK_CATEGORIES[0],
      applicability: 'user',
      severity: 'high',
      frameworks: ['owasp_llm_2025'],
    };
    expect(EnkryptPolicyRuleSchema.safeParse(rule).success).toBe(true);
    expect(EnkryptPolicyRuleSchema.safeParse({ ...rule, risk_category: 'unknown' }).success).toBe(
      false
    );
    expect(
      EnkryptPolicyRuleSchema.safeParse({
        ...rule,
        text: 'x'.repeat(ENKRYPT_DETECTOR_LIMITS.ruleTextLength + 1),
      }).success
    ).toBe(false);
  });

  it('shares PII-group save validation and keeps stored-only fields parseable', () => {
    const detectors = {
      injection_attack: { enabled: false, action: 'block' as const },
      pii: { enabled: true, action: 'block' as const, groups: [] as string[] },
      keyword_detector: { enabled: false, action: 'block' as const, banned_keywords: [] },
      topic_detector: { enabled: false, topic: [] },
      policy_violation: {
        enabled: false,
        action: 'block' as const,
        format: 'rules' as const,
        policy_text: '',
        rules: [],
      },
      toxicity: { enabled: false },
      nsfw: { enabled: false },
      bias: { enabled: false, action: 'log' as const },
      sponge_attack: { enabled: false },
    };
    expect(EnkryptInputDetectorsSchema.safeParse(detectors).success).toBe(false);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        pii: { enabled: false, action: 'block', groups: [] },
      }).success
    ).toBe(true);
    expect(
      EnkryptInputDetectorsSchema.safeParse({
        ...detectors,
        pii: { enabled: true, action: 'block', groups: ['api_key', 'api_key'] },
      }).success
    ).toBe(false);
  });
});

describe('organization role contract', () => {
  it('re-exports the canonical role list by reference', () => {
    expect(ORGANIZATION_ROLES).toBe(APP_SHARED_ORGANIZATION_ROLES);
  });
});

describe('AgentConfigSchema bounds', () => {
  it('accepts bare permission actions and per-tool glob maps', () => {
    expect(AgentConfigSchema.safeParse({ permission: 'allow' }).success).toBe(true);
    expect(
      AgentConfigSchema.safeParse({
        permission: { edit: 'deny', bash: { 'git *': 'allow', '*': 'ask' } },
      }).success
    ).toBe(true);
    expect(PermissionConfigSchema.safeParse(null).success).toBe(false);
  });

  it('rejects oversized permission tool maps and pattern maps', () => {
    const tools = Object.fromEntries(
      Array.from({ length: MAX_PERMISSION_TOOL_ENTRIES + 1 }, (_, index) => [
        `tool_${index}`,
        'allow',
      ])
    );
    expect(PermissionConfigSchema.safeParse(tools).success).toBe(false);

    const patterns = Object.fromEntries(
      Array.from({ length: MAX_PERMISSION_PATTERN_ENTRIES + 1 }, (_, index) => [
        `path/${index}`,
        'allow',
      ])
    );
    expect(PermissionConfigSchema.safeParse({ read: patterns }).success).toBe(false);
  });

  it('rejects overly long permission and option keys and serialized payloads', () => {
    const longKey = 'k'.repeat(MAX_PERMISSION_KEY_LENGTH + 1);
    expect(PermissionConfigSchema.safeParse({ [longKey]: 'allow' }).success).toBe(false);
    expect(PermissionConfigSchema.safeParse({ read: { [longKey]: 'allow' } }).success).toBe(false);

    const manyPatterns = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`path/${'x'.repeat(200)}/${index}`, 'allow'])
    );
    expect(PermissionConfigSchema.safeParse({ read: manyPatterns }).success).toBe(false);

    const largeRule = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`path/${'x'.repeat(240)}/${index}`, 'allow'])
    );
    const oversizedPermission = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [`tool_${index}`, largeRule])
    );
    expect(PermissionConfigSchema.safeParse(oversizedPermission).success).toBe(false);

    const oversizedOptions = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`key_${index}`, 'x'.repeat(10_000)])
    );
    expect(AgentConfigSchema.safeParse({ options: oversizedOptions }).success).toBe(false);
  });

  it('bounds options keys, values, nesting, and JSON compatibility', () => {
    const wide = Object.fromEntries(
      Array.from({ length: MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS + 1 }, (_, index) => [
        `key_${index}`,
        index,
      ])
    );
    expect(AgentConfigSchema.safeParse({ options: wide }).success).toBe(false);

    const longKey = Object.fromEntries([['k'.repeat(MAX_AGENT_OPTIONS_KEY_LENGTH + 1), 'value']]);
    expect(AgentConfigSchema.safeParse({ options: longKey }).success).toBe(false);

    let deep: unknown = 'leaf';
    for (let index = 0; index < MAX_AGENT_OPTIONS_NESTING_DEPTH + 2; index += 1) {
      deep = { nested: deep };
    }
    expect(AgentConfigSchema.safeParse({ options: { deep } }).success).toBe(false);

    const manyNodes = Object.fromEntries(
      Array.from({ length: MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS }, (_, index) => [
        `key_${index}`,
        Array.from({ length: MAX_AGENT_OPTIONS_TOTAL_NODES / 16 }, () => 1),
      ])
    );
    expect(AgentConfigSchema.safeParse({ options: manyNodes }).success).toBe(false);

    expect(AgentConfigSchema.safeParse({ options: { bad: undefined } }).success).toBe(false);
    expect(AgentConfigSchema.safeParse({ options: { bad: Number.NaN } }).success).toBe(false);
    expect(AgentConfigSchema.safeParse({ options: { bad: BigInt(1) } }).success).toBe(false);
  });

  it('accepts shared references and rejects cycles and wide arrays in options', () => {
    const shared = { value: 1 };
    expect(
      AgentConfigSchema.safeParse({ options: { first: shared, second: shared } }).success
    ).toBe(true);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(AgentConfigSchema.safeParse({ options: cyclic }).success).toBe(false);

    const wideArray = Array.from({ length: MAX_AGENT_OPTIONS_TOTAL_NODES + 1 }, () => null);
    expect(AgentConfigSchema.safeParse({ options: { wideArray } }).success).toBe(false);
  });

  it('reads stored configs that exceed the current write bounds', () => {
    const tools = Object.fromEntries(
      Array.from({ length: MAX_PERMISSION_TOOL_ENTRIES + 1 }, (_, index) => [
        `tool_${index}`,
        'allow',
      ])
    );
    const patterns = Object.fromEntries(
      Array.from({ length: MAX_PERMISSION_PATTERN_ENTRIES + 1 }, (_, index) => [
        `path/${index}`,
        'allow',
      ])
    );
    const stored = {
      permission: { ...tools, read: patterns },
      options: {
        [`key_${'k'.repeat(MAX_AGENT_OPTIONS_KEY_LENGTH)}`]: 'value',
        list: Array.from({ length: MAX_AGENT_OPTIONS_TOTAL_NODES + 1 }, () => null),
      },
    };
    expect(StoredAgentConfigSchema.safeParse(stored).success).toBe(true);
    expect(AgentConfigSchema.safeParse(stored).success).toBe(false);
  });
});

describe('Organization Kilo Pass contract', () => {
  it('re-exports the canonical agreement state and processing condition objects by reference', () => {
    expect(KiloPassOrgAgreementState).toBe(APP_SHARED_KILO_PASS_ORG_AGREEMENT_STATE);
    expect(KiloPassOrgBonusMode).toBe(APP_SHARED_KILO_PASS_ORG_BONUS_MODE);
    expect(KiloPassOrgProcessingCondition).toBe(APP_SHARED_KILO_PASS_ORG_PROCESSING_CONDITION);
  });
});

describe('organization browser control contract', () => {
  it('re-exports the canonical mode tuple by reference and validates every mode', () => {
    expect(ORGANIZATION_BROWSER_CONTROL_MODES).toBe(APP_SHARED_ORGANIZATION_BROWSER_CONTROL_MODES);
    expect(OrganizationBrowserControlSchema.options).toEqual([
      ...APP_SHARED_ORGANIZATION_BROWSER_CONTROL_MODES,
    ]);
    for (const mode of APP_SHARED_ORGANIZATION_BROWSER_CONTROL_MODES) {
      expect(OrganizationBrowserControlSchema.safeParse(mode).success).toBe(true);
    }
  });
});

describe('Impact referral product and advocate program mapping', () => {
  it('maps every product to a program key and back exhaustively', () => {
    expect(Object.keys(IMPACT_ADVOCATE_PROGRAM_KEY_BY_PRODUCT).sort()).toEqual(
      Object.values(ImpactReferralProduct).sort()
    );
    expect(Object.keys(IMPACT_REFERRAL_PRODUCT_BY_PROGRAM_KEY).sort()).toEqual(
      Object.values(ImpactAdvocateProgramKey).sort()
    );

    for (const product of Object.values(ImpactReferralProduct)) {
      const programKey = getImpactAdvocateProgramKeyForProduct(product);
      expect(getImpactReferralProductForProgramKey(programKey)).toBe(product);
    }
    for (const programKey of Object.values(ImpactAdvocateProgramKey)) {
      const product = getImpactReferralProductForProgramKey(programKey);
      expect(getImpactAdvocateProgramKeyForProduct(product)).toBe(programKey);
    }
  });

  it('resolves program keys with explicit program, then product, then Kilo Pass default', () => {
    expect(
      resolveImpactAdvocateProgramKey({
        programKey: ImpactAdvocateProgramKey.KiloClaw,
        product: ImpactReferralProduct.KiloPass,
      })
    ).toBe(ImpactAdvocateProgramKey.KiloClaw);
    expect(resolveImpactAdvocateProgramKey({ product: ImpactReferralProduct.KiloClaw })).toBe(
      ImpactAdvocateProgramKey.KiloClaw
    );
    expect(resolveImpactAdvocateProgramKey()).toBe(ImpactAdvocateProgramKey.KiloPass);
    expect(resolveImpactAdvocateProgramKey({ product: null, programKey: null })).toBe(
      ImpactAdvocateProgramKey.KiloPass
    );
  });

  it('resolves referral products with explicit product, then mapped program, then Kilo Pass default', () => {
    expect(
      resolveImpactReferralProduct({
        product: ImpactReferralProduct.KiloPass,
        programKey: ImpactAdvocateProgramKey.KiloClaw,
      })
    ).toBe(ImpactReferralProduct.KiloPass);
    expect(resolveImpactReferralProduct({ programKey: ImpactAdvocateProgramKey.KiloClaw })).toBe(
      ImpactReferralProduct.KiloClaw
    );
    expect(resolveImpactReferralProduct()).toBe(ImpactReferralProduct.KiloPass);
    expect(resolveImpactReferralProduct({ product: null, programKey: null })).toBe(
      ImpactReferralProduct.KiloPass
    );
  });
});

describe('API request log blob contract', () => {
  const enkryptEntry = {
    guardrail: 'input',
    scan: 'blocking',
    part: 'conversation',
    request: {
      text: 'hello',
      detectors: {},
      user_metadata: { organization_id: 'org-1' },
    },
    response: 'allowed',
    status_code: 200,
    error: null,
  };

  it('keys blobs by the UTC date of created_at', () => {
    expect(apiRequestLogBlobKey({ id: 'log-1', created_at: '2026-04-29 23:16:12.945123+00' })).toBe(
      '2026/04/29/log-1.json'
    );
    expect(apiRequestLogBlobKey({ id: 'log-2', created_at: '2026-04-30 01:16:12.945+02' })).toBe(
      '2026/04/29/log-2.json'
    );
  });

  it('keeps the Enkrypt request log guardrail enum aligned with the canonical directions', () => {
    expect(enkryptRequestLogSchema.shape.guardrail.options).toEqual([
      ...ENKRYPT_GUARDRAIL_DIRECTIONS,
    ]);
  });

  it('validates a blob with the shared Enkrypt request log schema', () => {
    expect(
      apiRequestLogBlobSchema.safeParse({
        version: 2,
        request: { prompt: 'hello' },
        response: 'ok',
        error: null,
        enkrypt: [enkryptEntry],
      }).success
    ).toBe(true);
    expect(enkryptRequestLogSchema.safeParse({ text: 'legacy' }).success).toBe(false);
  });
});

describe('organization mode contract', () => {
  it('accepts exactly the canonical tool group names in OrganizationModeConfigSchema', () => {
    for (const group of APP_SHARED_MODE_TOOL_GROUPS) {
      expect(
        OrganizationModeConfigSchema.safeParse({ roleDefinition: 'Role', groups: [group] }).success
      ).toBe(true);
    }
    expect(
      OrganizationModeConfigSchema.safeParse({ roleDefinition: 'Role', groups: ['other'] }).success
    ).toBe(false);
  });

  it('validates auto route slugs with the canonical slug bound and pattern', () => {
    const parseRoute = (slug: string) =>
      OrganizationAutoModelSettingsSchema.safeParse({
        routes: { [slug]: 'anthropic/claude-sonnet-4' },
        fallback_model: 'anthropic/claude-sonnet-4',
      }).success;

    expect(parseRoute('a'.repeat(APP_SHARED_MODE_SLUG_MAX_LENGTH))).toBe(true);
    expect(parseRoute('a'.repeat(APP_SHARED_MODE_SLUG_MAX_LENGTH + 1))).toBe(false);
    expect(parseRoute('review_er')).toBe(false);
  });
});
