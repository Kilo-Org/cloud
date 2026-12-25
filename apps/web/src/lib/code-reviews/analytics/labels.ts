import type {
  CodeReviewAnalyticsChangeType,
  CodeReviewAnalyticsClassificationConfidence,
  CodeReviewAnalyticsComplexityLevel,
  CodeReviewAnalyticsImpactLevel,
  CodeReviewFindingCategory,
  CodeReviewFindingSecurityClass,
  CodeReviewFindingSeverity,
} from '@kilocode/db/schema-types';

export const CODE_REVIEW_ANALYTICS_CHANGE_TYPE_LABELS = {
  bug_fix: 'Bug fix',
  feature: 'Feature',
  refactor: 'Refactor',
  maintenance: 'Maintenance',
  dependency: 'Dependency',
  test: 'Test',
  documentation: 'Documentation',
  mixed: 'Mixed',
  other: 'Other',
} as const satisfies Record<CodeReviewAnalyticsChangeType, string>;

export const CODE_REVIEW_ANALYTICS_IMPACT_LEVEL_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
} as const satisfies Record<CodeReviewAnalyticsImpactLevel, string>;

export const CODE_REVIEW_ANALYTICS_COMPLEXITY_LEVEL_LABELS = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
} as const satisfies Record<CodeReviewAnalyticsComplexityLevel, string>;

export const CODE_REVIEW_ANALYTICS_CLASSIFICATION_CONFIDENCE_LABELS = {
  low: 'Low confidence',
  medium: 'Medium confidence',
  high: 'High confidence',
} as const satisfies Record<CodeReviewAnalyticsClassificationConfidence, string>;

export const CODE_REVIEW_FINDING_SEVERITY_LABELS = {
  critical: 'Critical',
  warning: 'Warning',
  suggestion: 'Suggestion',
} as const satisfies Record<CodeReviewFindingSeverity, string>;

export const CODE_REVIEW_FINDING_CATEGORY_LABELS = {
  security: 'Security',
  correctness: 'Correctness',
  reliability: 'Reliability',
  data_integrity: 'Data integrity',
  performance: 'Performance',
  compatibility: 'Compatibility',
  maintainability: 'Maintainability',
  test_quality: 'Test quality',
  documentation: 'Documentation',
  accessibility: 'Accessibility',
  other: 'Other',
} as const satisfies Record<CodeReviewFindingCategory, string>;

export const CODE_REVIEW_FINDING_SECURITY_CLASS_LABELS = {
  auth_access: 'Authentication and access',
  injection: 'Injection',
  data_protection: 'Data protection',
  request_resource_boundary: 'Request and resource boundaries',
  deserialization_object_integrity: 'Deserialization and object integrity',
  dependency_supply_chain: 'Dependency and supply chain',
  memory_safety: 'Memory safety',
  availability: 'Availability',
  concurrency: 'Concurrency',
  security_configuration: 'Security configuration',
  other: 'Other',
} as const satisfies Record<CodeReviewFindingSecurityClass, string>;
