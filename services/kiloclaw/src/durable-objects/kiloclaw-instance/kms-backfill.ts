import {
  addKmsBackfillCount,
  classifyEnvelope,
  mapWithKmsConcurrency,
  type KmsBackfillAction,
  type KmsBackfillCounts,
  type KmsBackfillMode,
} from '@kilocode/encryption';
import {
  aadForEncryptedSecret,
  buildKiloClawChannelSecretAad,
  buildKiloClawGoogleTarballAad,
} from '@kilocode/kiloclaw-secret-catalog';
import {
  createKiloClawKmsDecrypter,
  createKiloClawKmsEncrypter,
  decryptKiloClawEnvelope,
  KiloClawDecryptionKeyMissingError,
  type KiloClawEnvelopeDecryptDeps,
} from '../../kms-envelope';
import { readProviderSecret } from '../../secrets';
import {
  EncryptedEnvelopeSchema,
  PersistedStateSchema,
  type EncryptedEnvelope,
  type LegacyRsaEnvelope,
  type PersistedState,
} from '../../schemas/instance-config';
import type { KiloClawEnv } from '../../types';
import { doWarn } from './log';
import type { InstanceMutableState } from './types';

export type KmsBackfillInput = { action: KmsBackfillAction; mode: KmsBackfillMode };
export type KmsBackfillResult = { counts: KmsBackfillCounts };

export type KmsBackfillRuntime = {
  env: Pick<KiloClawEnv, 'KMS_GCP' | 'AGENT_ENV_VARS_PRIVATE_KEY'>;
  /** The live DO state. Other RPCs run while KMS calls are in flight: re-read it after each await. */
  state: InstanceMutableState;
  persist: (patch: Partial<PersistedState>) => Promise<void>;
};

type LeafRef =
  | { field: 'encryptedSecrets' | 'channels'; key: string }
  | { field: 'googleCredentials' };

type Leaf = { ref: LeafRef; envelope: EncryptedEnvelope; aad: () => string };
type LegacyLeaf = Leaf & { previous: LegacyRsaEnvelope };
type Rewrapped = { ref: LeafRef; previous: LegacyRsaEnvelope; next: EncryptedEnvelope };

/**
 * Every envelope the DO stores, each bound to the canonical AAD its reader uses: `encryptedSecrets`
 * (channel env vars keep the channel AAD), the legacy `channels` mirror, and the gog tarball.
 */
function collectLeaves(state: InstanceMutableState, sandboxId: string): Leaf[] {
  const leaves: Leaf[] = [];
  const secrets: Record<string, EncryptedEnvelope> = state.encryptedSecrets ?? {};
  for (const [key, envelope] of Object.entries(secrets)) {
    leaves.push({
      ref: { field: 'encryptedSecrets', key },
      envelope,
      aad: () => aadForEncryptedSecret(sandboxId, key),
    });
  }
  const channels: Record<string, EncryptedEnvelope | undefined> = state.channels ?? {};
  for (const [key, envelope] of Object.entries(channels)) {
    if (!envelope) continue;
    leaves.push({
      ref: { field: 'channels', key },
      envelope,
      aad: () => buildKiloClawChannelSecretAad(sandboxId, key),
    });
  }
  if (state.googleCredentials) {
    leaves.push({
      ref: { field: 'googleCredentials' },
      envelope: state.googleCredentials.gogConfigTarball,
      aad: () => buildKiloClawGoogleTarballAad(sandboxId),
    });
  }
  return leaves;
}

/** `classifyEnvelope` decides; the `in` check only narrows the stored union for TypeScript. */
function legacyRsaEnvelope(envelope: EncryptedEnvelope): LegacyRsaEnvelope | null {
  return classifyEnvelope(envelope) === 'legacy-rsa' && 'encryptedDEK' in envelope
    ? envelope
    : null;
}

function isSameLegacyEnvelope(
  current: EncryptedEnvelope | undefined,
  previous: LegacyRsaEnvelope
): boolean {
  return (
    current !== undefined &&
    'encryptedDEK' in current &&
    current.encryptedDEK === previous.encryptedDEK &&
    current.encryptedData === previous.encryptedData
  );
}

async function verifyKmsLeaves(
  env: KmsBackfillRuntime['env'],
  leaves: Leaf[],
  counts: KmsBackfillCounts
): Promise<void> {
  const kms = createKiloClawKmsDecrypter(env);
  if (!kms) {
    throw new KiloClawDecryptionKeyMissingError(
      'KMS_GCP binding is required to verify gcp-kms envelopes'
    );
  }
  const deps: KiloClawEnvelopeDecryptDeps = {
    kms,
    legacyPrivateKey: () => Promise.resolve(undefined),
  };
  // One bad envelope counts as a failure; the rest still verify so the operator sees every failure.
  const results = await mapWithKmsConcurrency(leaves, async leaf => {
    try {
      return (await decryptKiloClawEnvelope(leaf.envelope, leaf.aad, deps)).length > 0;
    } catch {
      return false;
    }
  });
  for (const ok of results) addKmsBackfillCount(counts, ok ? 'verify_ok' : 'verify_failed');
}

async function unwrapLegacyLeaf(
  state: InstanceMutableState,
  leaf: LegacyLeaf,
  deps: KiloClawEnvelopeDecryptDeps
): Promise<{ aad: string; plaintext: string } | null> {
  try {
    const aad = leaf.aad();
    const plaintext = await decryptKiloClawEnvelope(leaf.previous, aad, deps);
    if (plaintext.length > 0) return { aad, plaintext };
    doWarn(state, 'KMS backfill left an empty legacy RSA envelope unmigrated', {
      field: leaf.ref.field,
    });
  } catch (err) {
    doWarn(state, 'KMS backfill could not unwrap a legacy RSA envelope', {
      field: leaf.ref.field,
      errorName: err instanceof Error ? err.name : 'unknown',
    });
  }
  return null;
}

async function migrateLegacyLeaves(
  rt: KmsBackfillRuntime,
  sandboxId: string,
  leaves: LegacyLeaf[],
  counts: KmsBackfillCounts
): Promise<void> {
  const kms = createKiloClawKmsEncrypter(rt.env);
  if (!kms) {
    throw new KiloClawDecryptionKeyMissingError(
      'KMS_GCP binding is required to migrate legacy RSA envelopes'
    );
  }
  const privateKey = await readProviderSecret(rt.env, 'AGENT_ENV_VARS_PRIVATE_KEY');
  if (!privateKey) {
    throw new KiloClawDecryptionKeyMissingError(
      'AGENT_ENV_VARS_PRIVATE_KEY is required to migrate legacy RSA envelopes'
    );
  }
  const deps: KiloClawEnvelopeDecryptDeps = {
    kms: null,
    legacyPrivateKey: () => Promise.resolve(privateKey),
  };

  // A KMS failure rejects the whole call before any write: no RSA fallback is ever kept.
  const rewrapped = await mapWithKmsConcurrency(leaves, async (leaf): Promise<Rewrapped | null> => {
    const unwrapped = await unwrapLegacyLeaf(rt.state, leaf, deps);
    if (!unwrapped) return null;
    const sealed = await kms.encrypt(unwrapped.plaintext, unwrapped.aad);
    return {
      ref: leaf.ref,
      previous: leaf.previous,
      next: EncryptedEnvelopeSchema.parse(JSON.parse(sealed)),
    };
  });

  // No await from here until persist: the re-check and the swap run in one turn of the DO, so
  // a writer that replaced or removed a leaf while KMS calls were in flight keeps its write.
  const { state } = rt;
  const ready = rewrapped.filter(item => item !== null);
  if (state.sandboxId !== sandboxId) {
    addKmsBackfillCount(counts, 'conflicted', ready.length);
    return;
  }
  const secrets: Record<string, EncryptedEnvelope> | null = state.encryptedSecrets && {
    ...state.encryptedSecrets,
  };
  const channels: Record<string, EncryptedEnvelope | undefined> | null = state.channels && {
    ...state.channels,
  };
  let google = state.googleCredentials;
  let migrated = 0;
  for (const { ref, previous, next } of ready) {
    let swapped = false;
    if (ref.field === 'googleCredentials') {
      if (google && isSameLegacyEnvelope(google.gogConfigTarball, previous)) {
        google = { ...google, gogConfigTarball: next };
        swapped = true;
      }
    } else {
      const target = ref.field === 'encryptedSecrets' ? secrets : channels;
      if (target && isSameLegacyEnvelope(target[ref.key], previous)) {
        target[ref.key] = next;
        swapped = true;
      }
    }
    if (swapped) migrated++;
    addKmsBackfillCount(counts, swapped ? 'migrated' : 'conflicted');
  }
  if (migrated === 0) return;

  // Parsed through the persisted schema: a value loadState() rejects would reset the whole DO.
  const update = {
    encryptedSecrets: PersistedStateSchema.shape.encryptedSecrets.parse(secrets),
    channels: PersistedStateSchema.shape.channels.parse(channels),
    googleCredentials: PersistedStateSchema.shape.googleCredentials.parse(google),
  } satisfies Partial<PersistedState>;
  state.encryptedSecrets = update.encryptedSecrets;
  state.channels = update.channels;
  state.googleCredentials = update.googleCredentials;
  await rt.persist(update);
}

/**
 * IMP-19 Phase 4 backfill and verification of every envelope in this DO, under its own sandboxId.
 * Counts are per stored envelope; a DO with nothing to scan counts once as `skipped`.
 *
 * - `backfill` + `dry-run`: classify only. No KMS call, no write.
 * - `backfill` + `apply`: unwrap each `legacy-rsa` envelope with the RSA key, seal it under KMS,
 *   and persist only the envelopes still unchanged once every seal finished.
 * - `verify`, either mode: no write. A `legacy-rsa` or unrecognized envelope fails; every `gcp-kms`
 *   envelope must decrypt through Cloud KMS with its canonical AAD to a non-empty value.
 */
export async function runKmsBackfill(
  rt: KmsBackfillRuntime,
  input: KmsBackfillInput
): Promise<KmsBackfillResult> {
  const { state } = rt;
  const sandboxId = state.sandboxId;
  // Status null: never provisioned, or wiped after destroy. `destroying` never reads secrets again.
  const leaves =
    sandboxId && state.status !== null && state.status !== 'destroying'
      ? collectLeaves(state, sandboxId)
      : [];
  if (!sandboxId || leaves.length === 0) return { counts: { scanned: 1, skipped: 1 } };

  const counts: KmsBackfillCounts = {};
  const kmsLeaves: Leaf[] = [];
  const legacyLeaves: LegacyLeaf[] = [];
  for (const leaf of leaves) {
    addKmsBackfillCount(counts, 'scanned');
    if (classifyEnvelope(leaf.envelope) === 'gcp-kms') {
      addKmsBackfillCount(counts, 'already_kms');
      kmsLeaves.push(leaf);
      continue;
    }
    const previous = legacyRsaEnvelope(leaf.envelope);
    if (previous) {
      addKmsBackfillCount(counts, 'legacy_rsa');
      legacyLeaves.push({ ...leaf, previous });
      continue;
    }
    addKmsBackfillCount(counts, 'unknown');
  }

  if (input.action === 'verify') {
    addKmsBackfillCount(counts, 'verify_failed', leaves.length - kmsLeaves.length);
    if (kmsLeaves.length > 0) await verifyKmsLeaves(rt.env, kmsLeaves, counts);
    return { counts };
  }
  if (input.mode === 'apply' && legacyLeaves.length > 0) {
    await migrateLegacyLeaves(rt, sandboxId, legacyLeaves, counts);
  }
  return { counts };
}
