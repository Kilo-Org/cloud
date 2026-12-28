import { computeBillingPolicySchema } from '@kilocode/container-usage';
import { z } from 'zod';

export const recordedBillingAdmissionSchema = z.strictObject({
  admitted: z.literal(true),
  policy: computeBillingPolicySchema.optional(),
  billingGeneration: z.string().min(1),
});
export type RecordedBillingAdmission = z.infer<typeof recordedBillingAdmissionSchema>;

export const workspaceBillingAdmissionSchema = recordedBillingAdmissionSchema.extend({
  allocationId: z.string().min(1),
});
export type WorkspaceBillingAdmissionRecord = z.infer<typeof workspaceBillingAdmissionSchema>;
