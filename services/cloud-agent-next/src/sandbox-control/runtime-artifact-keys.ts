export const RUNTIME_ARTIFACT_STORAGE_PREFIX = 'runtime-artifacts/v1/';
export const RUNTIME_ARTIFACT_OBJECT_PREFIX = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}objects/`;
export const RUNTIME_ARTIFACT_RELEASE_PREFIX = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}releases/`;
export const RUNTIME_ARTIFACT_BASE_PREFIX = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}bases/`;
export const RUNTIME_ARTIFACT_HANDOFF_PREFIX = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}handoffs/`;
export const RUNTIME_ARTIFACT_SOURCE_PREFIX = `${RUNTIME_ARTIFACT_STORAGE_PREFIX}sources/`;

const SOURCE_SHA_PATTERN = /^[a-f0-9]{40}$/;
const RUNTIME_ARTIFACT_KEY_PATTERN = new RegExp(
  `^${RUNTIME_ARTIFACT_STORAGE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[a-z0-9/._-]+$`
);

export function runtimeArtifactObjectKey(sha256: string): string {
  return `${RUNTIME_ARTIFACT_OBJECT_PREFIX}${sha256}`;
}

export function runtimeArtifactReleaseKey(sha256: string): string {
  return `${RUNTIME_ARTIFACT_RELEASE_PREFIX}${sha256}.json`;
}

export function runtimeArtifactBaseKey(inputId: string): string {
  return `${RUNTIME_ARTIFACT_BASE_PREFIX}${inputId}.json`;
}

export function runtimeArtifactHandoffKey(sourceSha: string): string {
  if (!SOURCE_SHA_PATTERN.test(sourceSha)) throw new Error('invalid runtime source sha');
  return `${RUNTIME_ARTIFACT_HANDOFF_PREFIX}${sourceSha}.json`;
}

export function runtimeArtifactCliSourceKey(cli: { version: string; sha256: string }): string {
  return `${RUNTIME_ARTIFACT_SOURCE_PREFIX}cli-linux-x64-baseline-${cli.version}-${cli.sha256}.tgz`;
}

export function isValidRuntimeArtifactKey(key: string): boolean {
  return RUNTIME_ARTIFACT_KEY_PATTERN.test(key) && !key.includes('..');
}

export function assertRuntimeArtifactKey(key: string): void {
  if (!isValidRuntimeArtifactKey(key)) throw new Error('invalid runtime artifact key');
}

/** Payload objects and cached source tarballs are large; descriptors and handoffs are small. */
export function isRuntimeArtifactPayloadKey(key: string): boolean {
  return (
    key.startsWith(RUNTIME_ARTIFACT_OBJECT_PREFIX) || key.startsWith(RUNTIME_ARTIFACT_SOURCE_PREFIX)
  );
}

export type ArtifactObjectStore = {
  putIfAbsent(key: string, bytes: Uint8Array, contentType: string): Promise<boolean>;
  getBytes(key: string): Promise<Uint8Array | null>;
};
