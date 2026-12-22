import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROBE_DOCKERFILE = join(import.meta.dirname, '..', 'container', 'Dockerfile');

/**
 * Reads the pinned CLI version from the runner Dockerfile. Fails closed when the pin is
 * missing or ambiguous so probe captures cannot silently diverge from the measured image.
 */
export function readProbeCliVersion(dockerfile: string = PROBE_DOCKERFILE): string {
  const content = readFileSync(dockerfile, 'utf8');
  const pinPattern = /^[ \t]*ARG[ \t]+KILO_CLI_VERSION=([^\s#]+)[ \t]*\r?$/gm;
  const versions = [...content.matchAll(pinPattern)].map(match => match[1]!);
  if (versions.length === 0) {
    throw new Error(`No KILO_CLI_VERSION pin found in ${dockerfile}`);
  }
  if (versions.length !== 1) {
    throw new Error(
      `Expected exactly one KILO_CLI_VERSION pin in ${dockerfile}, found ${versions.length}: ${versions.join(', ')}`
    );
  }
  return versions[0]!;
}
