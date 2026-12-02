import {
  readBackCallbackSecretCopy,
  releaseCallbackSecretCopy,
} from '../src/callback-secret-copy-release';
import {
  CALLBACK_COPY_SOURCE,
  CALLBACK_COPY_TARGET,
  callbackCopyArm,
  callbackCopyWriterMatchesArm,
  revokeCallbackCopyWriter,
} from '../src/callback-secret-copy';

async function readInput(): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (!Buffer.isBuffer(chunk)) throw new Error('readback_input');
    size += chunk.length;
    if (size > 16 * 1024) throw new Error('readback_input');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function main() {
  const [command, ...extra] = process.argv.slice(2);
  if (extra.length !== 0) return { outcome: 'refused', reason: 'unexpected_arguments' };
  if (command === 'revoke') {
    const token = process.env.CALLBACK_COPY_WRITER;
    if (!token) return { outcome: 'refused', reason: 'writer_missing' };
    const arm = callbackCopyArm.safeParse(await readInput());
    if (!arm.success || !callbackCopyWriterMatchesArm(token, arm.data)) {
      return { outcome: 'refused', reason: 'writer_scope' };
    }
    const proof = await revokeCallbackCopyWriter(token, fetch);
    return {
      source: CALLBACK_COPY_SOURCE,
      target: CALLBACK_COPY_TARGET,
      versionId: arm.data.versionId,
      ...proof,
      outcome: proof.revoked && proof.denialProved ? 'revoked' : 'reconciliation_required',
    };
  }
  if (command !== 'arm' && command !== 'readback') {
    return { outcome: 'refused', reason: 'unknown_command' };
  }
  const input = await readInput();
  const cloudflareMetadata = process.env.CALLBACK_COPY_CF_METADATA_TOKEN;
  const infisicalDescribe = process.env.CALLBACK_COPY_INFISICAL_DESCRIBE_TOKEN;
  if (!cloudflareMetadata || !infisicalDescribe) {
    return { outcome: 'refused', reason: 'readback_credentials_missing' };
  }
  if (command === 'readback') {
    return readBackCallbackSecretCopy(input, { cloudflareMetadata, infisicalDescribe });
  }
  const armPutUrl = process.env.CALLBACK_COPY_ARM_PUT_URL;
  if (!armPutUrl) return { outcome: 'refused', reason: 'arm_capability_missing' };
  return releaseCallbackSecretCopy(input, { cloudflareMetadata, infisicalDescribe, armPutUrl });
}

try {
  const receipt = await main();
  console.log(JSON.stringify(receipt));
  process.exitCode = ['released', 'matched', 'revoked'].includes(receipt.outcome) ? 0 : 1;
} catch {
  console.log(JSON.stringify({ outcome: 'refused', reason: 'readback_input' }));
  process.exitCode = 1;
}
