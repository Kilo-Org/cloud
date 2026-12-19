const directories = new Map<string, string>();

export function rememberAttachedRoot(rootKiloSessionId: string, directory: string): void {
  directories.set(rootKiloSessionId, directory);
}

export function forgetAttachedRoot(rootKiloSessionId: string, directory?: string): void {
  const attachedDirectory = directories.get(rootKiloSessionId);
  if (attachedDirectory === undefined) return;
  if (directory !== undefined && attachedDirectory !== directory) return;
  directories.delete(rootKiloSessionId);
}

export function rootForSession(
  kiloSessionId: string | undefined,
  directory?: string
): string | undefined {
  if (kiloSessionId === undefined) {
    if (!directory) return undefined;
    let match: string | undefined;
    for (const [sessionId, sessionDirectory] of directories) {
      if (sessionDirectory !== directory) continue;
      if (match !== undefined) return undefined;
      match = sessionId;
    }
    return match;
  }
  const sessionDirectory = directories.get(kiloSessionId);
  if (sessionDirectory === undefined) return undefined;
  if (directory !== undefined && sessionDirectory !== directory) return undefined;
  return kiloSessionId;
}

export function resetSessionDirectoryState(): void {
  directories.clear();
}

export function directoryForSession(kiloSessionId: string | undefined): string | undefined {
  return kiloSessionId ? directories.get(kiloSessionId) : undefined;
}
