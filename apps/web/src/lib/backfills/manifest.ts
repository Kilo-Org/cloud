export type BackfillCountField = 'missing' | 'unblocked';

type BackfillJobDefinition = {
  scheduledName: string;
  endpoint: string;
  countField: BackfillCountField;
  title: string;
  description: string;
  doneLabel: string;
  actionLabel: string;
  remainingLabel: string;
  processedLabel: string;
  auditAction: string;
};

export const BACKFILL_MANIFEST = {
  'normalized-email': {
    scheduledName: 'normalized_email',
    endpoint: '/admin/api/backfills/normalized-email',
    countField: 'missing',
    title: 'Normalized email',
    description:
      'Lowercase addresses, strip + aliases, remove Gmail dots, and canonicalize IDN domains.',
    doneLabel: 'All filled',
    actionLabel: 'Run batch',
    remainingLabel: 'missing',
    processedLabel: 'processed',
    auditAction: 'backfill.normalized_email.run',
  },
  'email-domain': {
    scheduledName: 'email_domain',
    endpoint: '/admin/api/backfills/email-domain',
    countField: 'missing',
    title: 'Email domain',
    description:
      'Extract the registrable domain (eTLD+1), e.g. example.co.uk from mail.example.co.uk.',
    doneLabel: 'All filled',
    actionLabel: 'Run batch',
    remainingLabel: 'missing',
    processedLabel: 'processed',
    auditAction: 'backfill.email_domain.run',
  },
  'block-blacklisted-domains': {
    scheduledName: 'block_blacklisted_domains',
    endpoint: '/admin/api/backfills/block-blacklisted-domains',
    countField: 'unblocked',
    title: 'Blacklisted domains',
    description: 'Block users with a blacklisted email domain who aren’t already blocked.',
    doneLabel: 'All blocked',
    actionLabel: 'Block users',
    remainingLabel: 'unblocked',
    processedLabel: 'blocked',
    auditAction: 'backfill.block_blacklisted_domains.run',
  },
  'blocked-at': {
    scheduledName: 'blocked_at',
    endpoint: '/admin/api/backfills/blocked-at',
    countField: 'missing',
    title: 'Block timestamp',
    description:
      'Estimate missing blocked_at from updated_at. Skip deleted users and leave the blocker unknown.',
    doneLabel: 'All filled',
    actionLabel: 'Run batch',
    remainingLabel: 'missing',
    processedLabel: 'processed',
    auditAction: 'backfill.blocked_at.run',
  },
  'blocked-user-pepper': {
    scheduledName: 'blocked_user_pepper',
    endpoint: '/admin/api/backfills/blocked-user-pepper',
    countField: 'missing',
    title: 'Blocked user pepper',
    description:
      'Set missing peppers for blocked users to revoke their existing API and device tokens.',
    doneLabel: 'All rotated',
    actionLabel: 'Run batch',
    remainingLabel: 'missing',
    processedLabel: 'processed',
    auditAction: 'backfill.blocked_user_pepper.run',
  },
  'safety-identifiers': {
    scheduledName: 'safety_identifiers',
    endpoint: '/admin/api/safety-identifiers',
    countField: 'missing',
    title: 'Safety identifiers',
    description:
      'Fill missing OpenRouter and Vercel safety identifiers without changing existing ones.',
    doneLabel: 'All filled',
    actionLabel: 'Run batch',
    remainingLabel: 'missing',
    processedLabel: 'processed',
    auditAction: 'backfill.safety_identifiers.run',
  },
} as const satisfies Record<string, BackfillJobDefinition>;

export type BackfillJobId = keyof typeof BACKFILL_MANIFEST;

export const BACKFILL_JOBS = Object.keys(BACKFILL_MANIFEST) as BackfillJobId[];

export type MissingBackfillJob = {
  [K in BackfillJobId]: (typeof BACKFILL_MANIFEST)[K]['countField'] extends 'missing' ? K : never;
}[BackfillJobId];

export const MISSING_BACKFILL_JOBS: readonly MissingBackfillJob[] = BACKFILL_JOBS.filter(
  (job): job is MissingBackfillJob => BACKFILL_MANIFEST[job].countField === 'missing'
);

export type MissingBackfillCounts = Record<MissingBackfillJob, number>;
