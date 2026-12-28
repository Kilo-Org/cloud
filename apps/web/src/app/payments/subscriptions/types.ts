import * as z from 'zod';
import {
  MAX_ORGANIZATION_SEATS,
  MAX_ORGANIZATION_SEATS_MESSAGE,
  MIN_ORGANIZATION_SEATS,
} from '@kilocode/web-shared/lib/organizations/constants';

export const SubscriptionsSeatQuantitySchema = z
  .number()
  .int('Quantity must be a whole number')
  .min(MIN_ORGANIZATION_SEATS)
  .max(MAX_ORGANIZATION_SEATS, MAX_ORGANIZATION_SEATS_MESSAGE);
