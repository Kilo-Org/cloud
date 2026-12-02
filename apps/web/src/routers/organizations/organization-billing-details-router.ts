import 'server-only';

import { TRPCError } from '@trpc/server';
import Stripe from 'stripe';
import { z } from 'zod';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationBillingMemberProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  BillingAddressSchema,
  StripeTaxIdTypeSchema,
} from '@kilocode/web-shared/lib/organizations/billing-details';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { getOrCreateStripeCustomerIdForOrganization } from '@/lib/organizations/organization-billing';

const MAX_TAX_IDS = 5;

const UpdateCustomerInputSchema = OrganizationIdInputSchema.extend({
  name: z.string().trim().min(1).max(200),
  address: BillingAddressSchema,
});

const AddTaxIdInputSchema = OrganizationIdInputSchema.extend({
  type: StripeTaxIdTypeSchema,
  value: z.string().trim().min(1).max(100),
});

const DeleteTaxIdInputSchema = OrganizationIdInputSchema.extend({
  taxId: z.string().trim().min(1).max(255),
});

async function runStripe<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Stripe.errors.StripeInvalidRequestError) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
    }
    throw error;
  }
}

type TaxIdView = { id: string; type: string; value: string };

function toTaxIdView(taxId: Stripe.TaxId): TaxIdView {
  return { id: taxId.id, type: taxId.type, value: taxId.value };
}

export const organizationBillingDetailsRouter = createTRPCRouter({
  get: organizationBillingMemberProcedure.query(async ({ input }) => {
    const customerId = await getOrCreateStripeCustomerIdForOrganization(input.organizationId);
    const client = await getStripeClient();
    const customer = await runStripe(() => client.customers.retrieve(customerId));

    if (customer.deleted) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Stripe customer not found' });
    }

    const taxIds = await runStripe(() =>
      client.customers.listTaxIds(customerId, { limit: MAX_TAX_IDS })
    );

    return {
      name: customer.name,
      address: {
        line1: customer.address?.line1 ?? null,
        line2: customer.address?.line2 ?? null,
        city: customer.address?.city ?? null,
        state: customer.address?.state ?? null,
        postal_code: customer.address?.postal_code ?? null,
        country: customer.address?.country ?? null,
      },
      taxIds: taxIds.data.map(toTaxIdView),
    };
  }),

  updateCustomer: organizationBillingMemberProcedure
    .input(UpdateCustomerInputSchema)
    .mutation(async ({ input, ctx }) => {
      const customerId = await getOrCreateStripeCustomerIdForOrganization(input.organizationId);
      const client = await getStripeClient();
      const customer = await runStripe(() =>
        client.customers.update(customerId, {
          name: input.name,
          address: input.address,
        })
      );

      await createAuditLog({
        action: 'organization.billing.update_customer',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Updated billing details for ${input.name}`,
        organization_id: input.organizationId,
      });

      return {
        name: customer.name,
        address: {
          line1: customer.address?.line1 ?? null,
          line2: customer.address?.line2 ?? null,
          city: customer.address?.city ?? null,
          state: customer.address?.state ?? null,
          postal_code: customer.address?.postal_code ?? null,
          country: customer.address?.country ?? null,
        },
      };
    }),

  addTaxId: organizationBillingMemberProcedure
    .input(AddTaxIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      const customerId = await getOrCreateStripeCustomerIdForOrganization(input.organizationId);
      const client = await getStripeClient();
      const existing = await runStripe(() => client.customers.listTaxIds(customerId, { limit: 6 }));

      if (existing.data.length >= MAX_TAX_IDS) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Stripe allows at most ${MAX_TAX_IDS} tax IDs per customer`,
        });
      }

      const taxId = await runStripe(() =>
        client.customers.createTaxId(customerId, { type: input.type, value: input.value })
      );

      await createAuditLog({
        action: 'organization.billing.add_tax_id',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Added ${input.type} tax ID`,
        organization_id: input.organizationId,
      });

      return toTaxIdView(taxId);
    }),

  deleteTaxId: organizationBillingMemberProcedure
    .input(DeleteTaxIdInputSchema)
    .mutation(async ({ input, ctx }) => {
      const customerId = await getOrCreateStripeCustomerIdForOrganization(input.organizationId);
      const client = await getStripeClient();
      const taxId = await runStripe(() => client.taxIds.retrieve(input.taxId));

      const taxIdCustomer =
        typeof taxId.customer === 'string' ? taxId.customer : (taxId.customer?.id ?? null);
      if (taxIdCustomer !== customerId) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Tax ID not found for this customer',
        });
      }

      await runStripe(() => client.taxIds.del(taxId.id));

      await createAuditLog({
        action: 'organization.billing.remove_tax_id',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Removed ${taxId.type} tax ID`,
        organization_id: input.organizationId,
      });

      return { id: taxId.id };
    }),
});
