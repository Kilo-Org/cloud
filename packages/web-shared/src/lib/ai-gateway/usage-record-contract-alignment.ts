import type { UsageRecordRequest } from '@kilocode/usage-contracts';
import type { CoreUsage, UsageMetaData } from './processUsage.types';

/**
 * Compile-time proof that the wire schemas stay aligned with the database types.
 * If a column is added to `microdollar_usage` (and so to `CoreUsage`) or a field to `UsageMetaData`
 * without updating the shared wire schemas, these assignments stop type-checking.
 * The Enkrypt enums are canonical in `@kilocode/usage-contracts` and re-exported by
 * `@kilocode/db/schema-types`, so they share one declaration and need no cross-check here.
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

const _coreContractIsExact: CoreUsageContractMatchesDb = true;
const _metadataContractIsExact: UsageMetadataContractMatchesType = true;
void _coreContractIsExact;
void _metadataContractIsExact;
