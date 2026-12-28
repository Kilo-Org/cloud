import 'server-only';

import type Stripe from 'stripe';

export type ServiceFeeTaxBehavior = Extract<Stripe.Price.TaxBehavior, 'exclusive' | 'inclusive'>;

export type ServiceFeeTaxPrincipal =
  | { kind: 'inline' }
  | {
      kind: 'price';
      priceId: string;
      taxBehavior?: Stripe.Price.TaxBehavior | null;
    };

export type ServiceFeeTaxInput = {
  source: 'inline_inherit' | 'price';
  taxBehavior?: ServiceFeeTaxBehavior;
};

export type StripePriceTaxReader = {
  prices: {
    retrieve(
      id: string,
      params?: Stripe.PriceRetrieveParams
    ): Promise<Pick<Stripe.Price, 'id' | 'tax_behavior'>>;
  };
};

const SERVICE_FEE_PRICE_TAX_BEHAVIOR_CACHE_MAX_SIZE = 100;
const SERVICE_FEE_PRICE_TAX_BEHAVIOR_CACHE_TTL_MS = 5 * 60 * 1000;

type CachedTaxBehavior = {
  value: ServiceFeeTaxBehavior;
  expiresAt: number;
};

type InflightTaxBehavior = {
  token: symbol;
  promise: Promise<ServiceFeeTaxBehavior>;
};

const priceTaxBehaviorCache = new Map<string, CachedTaxBehavior>();
const inflightTaxBehaviorRetrievals = new Map<string, InflightTaxBehavior>();

export function invalidateServiceFeePriceTaxBehaviorCache(priceId?: string): void {
  if (priceId === undefined) {
    priceTaxBehaviorCache.clear();
    inflightTaxBehaviorRetrievals.clear();
    return;
  }
  priceTaxBehaviorCache.delete(priceId);
  inflightTaxBehaviorRetrievals.delete(priceId);
}

function explicitTaxBehavior(
  value: Stripe.Price.TaxBehavior | null | undefined
): ServiceFeeTaxBehavior {
  if (value === 'inclusive') {
    return 'inclusive';
  }
  if (value === 'exclusive') {
    return 'exclusive';
  }
  throw new Error('service_fee_tax_behavior_unresolved');
}

function cachedTaxBehavior(priceId: string): ServiceFeeTaxBehavior | null {
  const entry = priceTaxBehaviorCache.get(priceId);
  if (!entry) {
    return null;
  }
  if (entry.expiresAt <= Date.now()) {
    priceTaxBehaviorCache.delete(priceId);
    return null;
  }
  return entry.value;
}

function storeCachedTaxBehavior(priceId: string, value: ServiceFeeTaxBehavior): void {
  priceTaxBehaviorCache.delete(priceId);
  priceTaxBehaviorCache.set(priceId, {
    value,
    expiresAt: Date.now() + SERVICE_FEE_PRICE_TAX_BEHAVIOR_CACHE_TTL_MS,
  });
  while (priceTaxBehaviorCache.size > SERVICE_FEE_PRICE_TAX_BEHAVIOR_CACHE_MAX_SIZE) {
    const oldest = priceTaxBehaviorCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    priceTaxBehaviorCache.delete(oldest);
  }
}

function loadPriceTaxBehavior(params: {
  stripe: StripePriceTaxReader;
  priceId: string;
}): Promise<ServiceFeeTaxBehavior> {
  const existing = inflightTaxBehaviorRetrievals.get(params.priceId);
  if (existing?.promise) {
    return existing.promise;
  }

  const token = Symbol(params.priceId);
  const entry: InflightTaxBehavior = { token, promise: undefined as never };
  inflightTaxBehaviorRetrievals.set(params.priceId, entry);
  entry.promise = retrievePriceTaxBehavior(params, token);
  return entry.promise;
}

async function retrievePriceTaxBehavior(
  params: { stripe: StripePriceTaxReader; priceId: string },
  token: symbol
): Promise<ServiceFeeTaxBehavior> {
  try {
    const price = await params.stripe.prices.retrieve(params.priceId);
    const behavior = explicitTaxBehavior(price.tax_behavior);
    if (inflightTaxBehaviorRetrievals.get(params.priceId)?.token === token) {
      storeCachedTaxBehavior(params.priceId, behavior);
    }
    return behavior;
  } finally {
    if (inflightTaxBehaviorRetrievals.get(params.priceId)?.token === token) {
      inflightTaxBehaviorRetrievals.delete(params.priceId);
    }
  }
}

/**
 * Inline principal lines omit `tax_behavior`. A fee line built the same way
 * inherits identical treatment without retrieving a Price.
 */
export function buildInheritedInlineServiceFeeTaxInput(): ServiceFeeTaxInput {
  return { source: 'inline_inherit' };
}

export async function readServiceFeeTaxBehaviorFromPrice(params: {
  stripe: StripePriceTaxReader;
  priceId: string;
}): Promise<ServiceFeeTaxInput> {
  const cached = cachedTaxBehavior(params.priceId);
  if (cached) {
    return { source: 'price', taxBehavior: cached };
  }
  const behavior = await loadPriceTaxBehavior(params);
  return { source: 'price', taxBehavior: behavior };
}

/**
 * Finance/tax treatment was confirmed on 2026-08-11: the service-fee line
 * follows the eligible product's Stripe tax behavior. Inline fee lines inherit
 * treatment; Price-based fee lines mirror an explicit inclusive/exclusive value.
 */
export async function resolveServiceFeeTaxInput(params: {
  principal: ServiceFeeTaxPrincipal;
  stripe?: StripePriceTaxReader;
}): Promise<ServiceFeeTaxInput> {
  if (params.principal.kind === 'inline') {
    return buildInheritedInlineServiceFeeTaxInput();
  }
  if (params.principal.taxBehavior !== undefined) {
    return {
      source: 'price',
      taxBehavior: explicitTaxBehavior(params.principal.taxBehavior),
    };
  }
  if (!params.stripe) {
    throw new Error('service_fee_tax_behavior_unresolved');
  }
  return readServiceFeeTaxBehaviorFromPrice({
    stripe: params.stripe,
    priceId: params.principal.priceId,
  });
}
