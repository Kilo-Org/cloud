import {
  ServiceFeeAssessmentWriteConflictError,
  sanitizeServiceFeeAssessmentMetadata,
  type ServiceFeeAssessmentRecord,
  type ServiceFeeAssessmentStore,
} from '@kilocode/web-shared/lib/service-fees/assessments';

export type InMemoryServiceFeeAssessmentStore = ServiceFeeAssessmentStore & {
  findByStripeInvoiceId(stripeInvoiceId: string): Promise<ServiceFeeAssessmentRecord | null>;
  findByStripePaymentIntentId(
    stripePaymentIntentId: string
  ): Promise<ServiceFeeAssessmentRecord | null>;
  findByStripeChargeId(stripeChargeId: string): Promise<ServiceFeeAssessmentRecord | null>;
};

function cloneRecord(record: ServiceFeeAssessmentRecord): ServiceFeeAssessmentRecord {
  return { ...record, metadata: structuredClone(record.metadata) };
}

export function createMemoryServiceFeeAssessmentStore(): InMemoryServiceFeeAssessmentStore {
  const rows = new Map<string, ServiceFeeAssessmentRecord>();

  const findBy = (
    matches: (candidate: ServiceFeeAssessmentRecord) => boolean
  ): ServiceFeeAssessmentRecord | null => {
    const row = [...rows.values()].find(matches);
    return row ? cloneRecord(row) : null;
  };

  const store: InMemoryServiceFeeAssessmentStore = {
    async transact(fn) {
      return fn(store);
    },
    async findByAssessmentKey(assessmentKey) {
      const row = rows.get(assessmentKey);
      return row ? cloneRecord(row) : null;
    },
    async findByStripeInvoiceId(stripeInvoiceId) {
      return findBy(candidate => candidate.stripeInvoiceId === stripeInvoiceId);
    },
    async findByStripePaymentIntentId(stripePaymentIntentId) {
      return findBy(candidate => candidate.stripePaymentIntentId === stripePaymentIntentId);
    },
    async findByStripeChargeId(stripeChargeId) {
      return findBy(candidate => candidate.stripeChargeId === stripeChargeId);
    },
    async insert(record) {
      if (rows.has(record.assessmentKey)) {
        throw new Error(`duplicate assessment_key ${record.assessmentKey}`);
      }
      const copy = cloneRecord(record);
      rows.set(record.assessmentKey, copy);
      return cloneRecord(copy);
    },
    async update(assessmentKey, patch, options) {
      const existing = rows.get(assessmentKey);
      if (!existing) throw new Error(`missing ${assessmentKey}`);
      if (
        options?.expectedMetadata !== undefined &&
        JSON.stringify(sanitizeServiceFeeAssessmentMetadata(existing.metadata)) !==
          JSON.stringify(sanitizeServiceFeeAssessmentMetadata(options.expectedMetadata))
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedRefunds !== undefined &&
        (existing.refundedProductMinor !== options.expectedRefunds.refundedProductMinor ||
          existing.refundedFeeMinor !== options.expectedRefunds.refundedFeeMinor ||
          existing.refundedGrossMinor !== options.expectedRefunds.refundedGrossMinor)
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      if (
        options?.expectedSettledAt !== undefined &&
        existing.settledAt !== options.expectedSettledAt
      ) {
        throw new ServiceFeeAssessmentWriteConflictError(assessmentKey);
      }
      const next: ServiceFeeAssessmentRecord = {
        ...existing,
        ...patch,
        metadata:
          patch.metadata !== undefined
            ? sanitizeServiceFeeAssessmentMetadata(patch.metadata)
            : structuredClone(existing.metadata),
      };
      rows.set(assessmentKey, cloneRecord(next));
      return cloneRecord(next);
    },
  };

  return store;
}
