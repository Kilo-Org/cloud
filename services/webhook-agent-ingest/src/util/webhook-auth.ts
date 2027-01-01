import { timingSafeEqual } from '@kilocode/encryption';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import {
  MIN_WEBHOOK_SECRET_LENGTH,
  meetsWebhookSecretStrength,
} from '@kilocode/worker-utils/webhook-trigger-target';

export { MIN_WEBHOOK_SECRET_LENGTH };

export type WebhookAuthInput = {
  header: string;
  secret: string;
};

export type StoredWebhookAuth = {
  header: string;
  secretHash: string;
};

export function assertWebhookSecretStrength(secret: string | null | undefined): void {
  if (!meetsWebhookSecretStrength(secret)) {
    throw new Error(`Webhook auth secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`);
  }
}

export function normalizeAuthHeader(header: string): string {
  return header.trim().toLowerCase();
}

export async function hashWebhookSecret(secret: string): Promise<string> {
  return sha256Hex(secret);
}

export async function compareWebhookSecret(hash: string, secret: string): Promise<boolean> {
  const candidateHash = await hashWebhookSecret(secret);
  return timingSafeEqual(hash, candidateHash);
}

export function sanitizeWebhookAuth(auth: StoredWebhookAuth | null): {
  webhookAuthHeader: string | undefined;
  webhookAuthConfigured: boolean;
} {
  if (!auth) {
    return { webhookAuthHeader: undefined, webhookAuthConfigured: false };
  }
  return {
    webhookAuthHeader: auth.header,
    webhookAuthConfigured: true,
  };
}
