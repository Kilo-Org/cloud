import type {
  SessionIdentityLookupResponse,
  SessionSummary,
  SessionSyncTenant,
} from './session-sync-internal-contract';

/**
 * Shared hosted-session identity contract and the one owner of the legacy `cli_sessions_v2`
 * fallback decision.
 *
 * Truth table (every migrated reader):
 *
 * | Authoritative result           | Legacy `cli_sessions_v2` fallback          |
 * | ------------------------------ | ------------------------------------------ |
 * | Confirmed historical identity  | Allowed                                    |
 * | Confirmed local CLI identity   | Allowed                                    |
 * | Deleted or retiring            | Forbidden                                  |
 * | Wrong tenant or creator        | Forbidden                                  |
 * | Access revoked                 | Forbidden                                  |
 * | Conflicting identifiers        | Forbidden                                  |
 * | Authoritative service unavailable | Forbidden (never grant access from stale data) |
 * | Unknown session                | Requires independent historical evidence   |
 *
 * Callers resolve the authoritative owners first (workspace manifest, Session Sync identity,
 * deletion journal) and pass the result and the legacy evidence to `decideLegacyFallback`. No
 * reader reads `cli_sessions_v2` before that decision allows it.
 */

export type HostedSessionTenant = SessionSyncTenant;

export type HostedSessionLineage =
  | { kind: 'workspace'; worktreeId: string }
  | { kind: 'standalone' }
  | {
      kind: 'descendant';
      parentSessionId: string | null;
      rootCloudAgentSessionId: string | null;
    }
  | { kind: 'local_cli' };

export type HostedSessionIdentity = {
  kiloSessionId: string;
  cloudAgentSessionId: string | null;
  /** The Session Sync creator index owner, when the caller knows it. */
  creatorUserId: string | null;
  tenant: HostedSessionTenant;
  cloudAgentSessionScopeId: string | null;
  lineage: HostedSessionLineage;
  /** The Session Sync summary when that authority answered, for row hydration. */
  summary?: SessionSummary;
};

export type HostedSessionConflictReason =
  | 'identifier_pair_mismatch'
  | 'authority_disagreement'
  | 'duplicate_identity';

export type HostedSessionLookupOutcome =
  | { kind: 'resolved'; identity: HostedSessionIdentity }
  | { kind: 'deleted'; source: 'session_sync' | 'legacy' }
  | { kind: 'retiring'; source: 'worktree' | 'legacy_retirement' }
  | { kind: 'wrong_tenant' }
  | { kind: 'wrong_creator' }
  | { kind: 'revoked' }
  | { kind: 'conflict'; reason: HostedSessionConflictReason }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'unknown' };

/** The legacy row fields the truth table classifies. */
export type LegacySessionRowView = {
  sessionId: string;
  kiloUserId: string;
  organizationId: string | null;
  cloudAgentSessionId: string | null;
  cloudAgentSessionScopeId: string | null;
  cloudAgentWorktreeId: string | null;
  parentSessionId: string | null;
};

export type LegacySessionEvidence =
  | { kind: 'local_cli'; row: LegacySessionRowView }
  | { kind: 'confirmed_historical'; row: LegacySessionRowView }
  | { kind: 'unconfirmed'; row: LegacySessionRowView }
  | { kind: 'absent' };

/**
 * Classify one scoped legacy row. A row with no Cloud Agent binding is a local CLI session. A
 * row with a hosted binding is historical only when an independent authoritative record confirms
 * that identity; the legacy row alone is not its own evidence while dual-writes are active.
 */
export function classifyLegacySessionEvidence(
  row: LegacySessionRowView | null,
  options: { historicalEvidence?: boolean } = {}
): LegacySessionEvidence {
  if (row === null) return { kind: 'absent' };
  const hasHostedBinding =
    row.cloudAgentSessionId !== null ||
    row.cloudAgentSessionScopeId !== null ||
    row.cloudAgentWorktreeId !== null;
  if (!hasHostedBinding) return { kind: 'local_cli', row };
  return options.historicalEvidence === true
    ? { kind: 'confirmed_historical', row }
    : { kind: 'unconfirmed', row };
}

export type LegacyFallbackBasis = 'confirmed_local_cli' | 'confirmed_historical';

export type LegacyFallbackDeniedReason =
  | 'authoritative_resolved'
  | 'deleted'
  | 'retiring'
  | 'wrong_tenant'
  | 'wrong_creator'
  | 'revoked'
  | 'conflict'
  | 'unavailable'
  | 'unknown_without_historical_evidence';

export type LegacyFallbackDecision =
  | { allow: true; basis: LegacyFallbackBasis; row: LegacySessionRowView }
  | { allow: false; reason: LegacyFallbackDeniedReason };

/**
 * The single legacy fallback decision. Every reader that may consult `cli_sessions_v2` calls
 * this function; a denial is absolute regardless of what the legacy row would have shown.
 */
export function decideLegacyFallback(
  outcome: HostedSessionLookupOutcome,
  evidence: LegacySessionEvidence
): LegacyFallbackDecision {
  switch (outcome.kind) {
    case 'resolved':
      return { allow: false, reason: 'authoritative_resolved' };
    case 'deleted':
      return { allow: false, reason: 'deleted' };
    case 'retiring':
      return { allow: false, reason: 'retiring' };
    case 'wrong_tenant':
      return { allow: false, reason: 'wrong_tenant' };
    case 'wrong_creator':
      return { allow: false, reason: 'wrong_creator' };
    case 'revoked':
      return { allow: false, reason: 'revoked' };
    case 'conflict':
      return { allow: false, reason: 'conflict' };
    case 'unavailable':
      return { allow: false, reason: 'unavailable' };
    case 'unknown':
      if (evidence.kind === 'local_cli') {
        return { allow: true, basis: 'confirmed_local_cli', row: evidence.row };
      }
      if (evidence.kind === 'confirmed_historical') {
        return { allow: true, basis: 'confirmed_historical', row: evidence.row };
      }
      return { allow: false, reason: 'unknown_without_historical_evidence' };
  }
}

export type HostedSessionResolution<TLegacy> =
  | { status: 'resolved'; identity: HostedSessionIdentity }
  | { status: 'fallback'; basis: LegacyFallbackBasis; legacy: TLegacy }
  | { status: 'denied'; reason: LegacyFallbackDeniedReason };

export type LegacyFallbackCandidate<TLegacy> = {
  legacy: TLegacy;
  view: LegacySessionRowView;
};

/**
 * Applies the truth table around one authoritative lookup. The legacy read runs only when the
 * authoritative owners answered `unknown`. An authoritative error is `unavailable` and never
 * falls back. `historicalEvidence` must come from an independent durable record, not from the
 * legacy row being considered.
 */
export async function resolveWithLegacyFallback<TLegacy>(input: {
  authoritative: () => Promise<HostedSessionLookupOutcome>;
  readLegacy: () => Promise<LegacyFallbackCandidate<TLegacy> | null>;
  historicalEvidence?: boolean;
}): Promise<HostedSessionResolution<TLegacy>> {
  let outcome: HostedSessionLookupOutcome;
  try {
    outcome = await input.authoritative();
  } catch (error) {
    outcome = {
      kind: 'unavailable',
      reason: error instanceof Error ? error.name : 'authoritative_error',
    };
  }
  if (outcome.kind === 'resolved') return { status: 'resolved', identity: outcome.identity };
  if (outcome.kind !== 'unknown') {
    return { status: 'denied', reason: (outcome as { kind: LegacyFallbackDeniedReason }).kind };
  }
  let candidate: LegacyFallbackCandidate<TLegacy> | null;
  try {
    candidate = await input.readLegacy();
  } catch {
    return { status: 'denied', reason: 'unavailable' };
  }
  const evidence = classifyLegacySessionEvidence(candidate?.view ?? null, {
    historicalEvidence: input.historicalEvidence === true,
  });
  const decision = decideLegacyFallback(outcome, evidence);
  if (!decision.allow) return { status: 'denied', reason: decision.reason };
  if (candidate === null)
    return { status: 'denied', reason: 'unknown_without_historical_evidence' };
  return { status: 'fallback', basis: decision.basis, legacy: candidate.legacy };
}

/**
 * Maps one creator-scoped Session Sync identity response into the shared outcome vocabulary.
 * Identifier mismatches between the request and the summary are conflicts, never fallbacks.
 */
export function classifySessionSyncIdentityResponse(input: {
  response: SessionIdentityLookupResponse;
  expected: {
    creatorUserId: string;
    sessionId?: string;
    cloudAgentSessionId?: string;
    tenant?: HostedSessionTenant;
  };
}): HostedSessionLookupOutcome {
  const { response, expected } = input;
  switch (response.outcome) {
    case 'absent':
      return { kind: 'unknown' };
    case 'conflict':
      return { kind: 'conflict', reason: 'identifier_pair_mismatch' };
    case 'tenant_mismatch':
      return { kind: 'wrong_tenant' };
    case 'revoked':
      return { kind: 'revoked' };
    case 'deleted': {
      if (expected.tenant !== undefined && !sameTenant(response.tenant, expected.tenant)) {
        return { kind: 'wrong_tenant' };
      }
      if (expected.sessionId !== undefined && response.sessionID !== expected.sessionId) {
        return { kind: 'conflict', reason: 'identifier_pair_mismatch' };
      }
      return { kind: 'deleted', source: 'session_sync' };
    }
    case 'live': {
      const summary = response.summary;
      if (expected.tenant !== undefined && !sameTenant(summary.tenant, expected.tenant)) {
        return { kind: 'wrong_tenant' };
      }
      if (expected.sessionId !== undefined && summary.sessionID !== expected.sessionId) {
        return { kind: 'conflict', reason: 'identifier_pair_mismatch' };
      }
      if (
        expected.cloudAgentSessionId !== undefined &&
        summary.cloudAgentSessionId !== expected.cloudAgentSessionId
      ) {
        return { kind: 'conflict', reason: 'identifier_pair_mismatch' };
      }
      const lineage = response.lineage;
      let resolvedLineage: HostedSessionLineage;
      let cloudAgentSessionScopeId: string | null;
      if (lineage.kind === 'descendant') {
        resolvedLineage = {
          kind: 'descendant',
          parentSessionId: lineage.parentSessionId,
          rootCloudAgentSessionId: lineage.rootCloudAgentSessionId,
        };
        cloudAgentSessionScopeId = lineage.rootCloudAgentSessionId;
      } else if (lineage.kind === 'local_cli') {
        resolvedLineage = { kind: 'local_cli' };
        cloudAgentSessionScopeId = null;
      } else if (summary.cloudAgentSessionId !== null) {
        resolvedLineage = { kind: 'standalone' };
        cloudAgentSessionScopeId = summary.cloudAgentSessionId;
      } else {
        resolvedLineage =
          lineage.kind === 'hosted'
            ? { kind: 'standalone' }
            : { kind: 'descendant', parentSessionId: null, rootCloudAgentSessionId: null };
        cloudAgentSessionScopeId = null;
      }
      return {
        kind: 'resolved',
        identity: {
          kiloSessionId: summary.sessionID,
          cloudAgentSessionId: summary.cloudAgentSessionId,
          creatorUserId: expected.creatorUserId,
          tenant: summary.tenant,
          cloudAgentSessionScopeId,
          lineage: resolvedLineage,
          summary,
        },
      };
    }
  }
}

export function sameTenant(left: HostedSessionTenant, right: HostedSessionTenant): boolean {
  return left.type === right.type && left.id === right.id;
}
