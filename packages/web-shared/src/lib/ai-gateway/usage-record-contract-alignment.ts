import type { EnkryptUsageWrite, UsageRecordRequest } from '@kilocode/usage-contracts';
import type {
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
  EnkryptInputDetectors,
} from '@kilocode/db/schema-types';
import type { CoreUsage, UsageMetaData } from './processUsage.types';

/**
 * Compile-time proof that the shared Enkrypt wire schemas and database types stay aligned.
 * If a column is added to `microdollar_usage` (and so to `CoreUsage`) or a field to
 * `UsageMetaData` without updating the shared wire schemas, these assignments stop type-checking.
 * These checks also prove the database types and `EnkryptInputDetectorsSchema` keys stay
 * aligned with the `@kilocode/usage-contracts` enums.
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
export type EnkryptInputDetectorKeysMatchDb = AssertExact<
  keyof EnkryptInputDetectors,
  EnkryptDetectorId
>;

const _coreContractIsExact: CoreUsageContractMatchesDb = true;
const _metadataContractIsExact: UsageMetadataContractMatchesType = true;
const _enkryptDecisionIsExact: EnkryptDecisionContractMatchesDb = true;
const _enkryptGuardrailIsExact: EnkryptGuardrailContractMatchesDb = true;
const _enkryptDetectorIsExact: EnkryptDetectorContractMatchesDb = true;
const _enkryptInputDetectorKeysAreExact: EnkryptInputDetectorKeysMatchDb = true;
void _coreContractIsExact;
void _metadataContractIsExact;
void _enkryptDecisionIsExact;
void _enkryptGuardrailIsExact;
void _enkryptDetectorIsExact;
void _enkryptInputDetectorKeysAreExact;
