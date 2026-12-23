export const PAYMENT_METHOD_STATUS = [
  'stytch welcome credits',
  'has hold',
  'none',
  'eligible for hold',
  'prev. eligible',
  'all deleted',
  'has ineligible',
] as const;

export type PaymentMethodStatus = (typeof PAYMENT_METHOD_STATUS)[number];
