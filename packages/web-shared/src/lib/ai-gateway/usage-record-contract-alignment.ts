import type {
  EnkryptDetectorId as CanonicalEnkryptDetectorId,
  EnkryptGuardrailDecision as CanonicalEnkryptGuardrailDecision,
  EnkryptGuardrailDirection as CanonicalEnkryptGuardrailDirection,
  EnkryptUsageWrite,
  UsageRecordRequest,
} from '@kilocode/usage-contracts';
import type {
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
  EnkryptInputDetectors,
} from '@kilocode/db/schema-types';
import type { CoreUsage, UsageMetaData } from './processUsage.types';

/**
 * Compile-time proof that the canonical Enkrypt enums, wire schemas, and database types stay
 * aligned. If a column is added to `microdollar_usage` (and so to `CoreUsage`) or a field to
 * `UsageMetaData` without updating the shared wire schemas, these assignments stop type-checking.
 * The Enkrypt enums live in `@kilocode/usage-contracts`; these checks also prove the database
 * re-exports and `EnkryptInputDetectorsSchema` keys match them exactly.
 */
type AssertExact<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? true
    : never
  : never;

export type CoreUsageContractMatchesDb = AssertExact<UsageRecordRequest['core'], CoreUsage>;
export type UsageMetadataContractMatchesType = AssertExact<
  UsageRecordRequest['metadata'],
  UsageMetaData
>;
export type EnkryptDecisionContractMatchesDb = AssertExact<
  EnkryptUsageWrite['decision'],
  EnkryptGuardrailDecision
>;
export type EnkryptGuardrailContractMatchesDb = AssertExact<
  EnkryptUsageWrite['guardrail'],
  EnkryptGuardrailDirection
>;
export type EnkryptDetectorContractMatchesDb = AssertExact<
  NonNullable<EnkryptUsageWrite['detectorsFired']>[number],
  EnkryptDetectorId
>;
export type EnkryptCanonicalDecisionMatchesDb = AssertExact<
  CanonicalEnkryptGuardrailDecision,
  EnkryptGuardrailDecision
>;
export type EnkryptCanonicalGuardrailMatchesDb = AssertExact<
  CanonicalEnkryptGuardrailDirection,
  EnkryptGuardrailDirection
>;
export type EnkryptCanonicalDetectorMatchesDb = AssertExact<
  CanonicalEnkryptDetectorId,
  EnkryptDetectorId
>;
export type EnkryptInputDetectorKeysMatchDb = AssertExact<
  keyof EnkryptInputDetectors,
  EnkryptDetectorId
>;

const _coreContractIsExact: CoreUsageContractMatchesDb = true;
const _metadataContractIsExact: UsageMetadataContractMatchesType = true;
const _enkryptDecisionIsExact: EnkryptDecisionContractMatchesDb = true;
const _enkryptGuardrailIsExact: EnkryptGuardrailContractMatchesDb = true;
const _enkryptDetectorIsExact: EnkryptDetectorContractMatchesDb = true;
const _enkryptCanonicalDecisionIsExact: EnkryptCanonicalDecisionMatchesDb = true;
const _enkryptCanonicalGuardrailIsExact: EnkryptCanonicalGuardrailMatchesDb = true;
const _enkryptCanonicalDetectorIsExact: EnkryptCanonicalDetectorMatchesDb = true;
const _enkryptInputDetectorKeysAreExact: EnkryptInputDetectorKeysMatchDb = true;
void _coreContractIsExact;
void _metadataContractIsExact;
void _enkryptDecisionIsExact;
void _enkryptGuardrailIsExact;
void _enkryptDetectorIsExact;
void _enkryptCanonicalDecisionIsExact;
void _enkryptCanonicalGuardrailIsExact;
void _enkryptCanonicalDetectorIsExact;
void _enkryptInputDetectorKeysAreExact;
