export const EDITOR_SOURCE_COOKIE_NAME = 'kilo-editor-source';
export const EDITOR_SOURCE_COOKIE_PATH = '/';
export const EDITOR_SOURCE_COOKIE_MAX_AGE = 31_536_000;
export const EDITOR_SOURCE_COOKIE_SAME_SITE = 'lax' as const;

export type EditorSourceCookieOptions = {
  httpOnly: false;
  secure: boolean;
  path: string;
  maxAge: number;
  sameSite: typeof EDITOR_SOURCE_COOKIE_SAME_SITE;
};

export function encodeEditorSource(source: string): string {
  return encodeURIComponent(source);
}

export function decodeEditorSource(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

export function getEditorSourceCookieOptions(
  secure = process.env.NODE_ENV === 'production'
): EditorSourceCookieOptions {
  return {
    httpOnly: false,
    secure,
    path: EDITOR_SOURCE_COOKIE_PATH,
    maxAge: EDITOR_SOURCE_COOKIE_MAX_AGE,
    sameSite: EDITOR_SOURCE_COOKIE_SAME_SITE,
  };
}

export function serializeEditorSourceCookie(
  source: string,
  options: EditorSourceCookieOptions = getEditorSourceCookieOptions()
): string {
  const parts = [
    `${EDITOR_SOURCE_COOKIE_NAME}=${encodeEditorSource(source)}`,
    `Path=${options.path}`,
    `Max-Age=${options.maxAge}`,
    `SameSite=${options.sameSite === 'lax' ? 'Lax' : options.sameSite}`,
  ];
  if (options.secure) parts.push('Secure');
  if (options.httpOnly) parts.push('HttpOnly');
  return parts.join('; ');
}

export function readEditorSourceCookie(cookieHeader?: string): string | undefined {
  const header =
    cookieHeader ??
    (typeof document !== 'undefined' && typeof document.cookie === 'string'
      ? document.cookie
      : undefined);
  if (!header) return undefined;

  for (const entry of header.split(';')) {
    const separator = entry.indexOf('=');
    if (separator === -1) continue;
    if (entry.slice(0, separator).trim() !== EDITOR_SOURCE_COOKIE_NAME) continue;
    return decodeEditorSource(entry.slice(separator + 1).trim());
  }
  return undefined;
}

const listeners = new Set<() => void>();

export function subscribeEditorSource(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyEditorSourceListeners() {
  for (const listener of [...listeners]) listener();
}

export function getEditorSourceSnapshot(): string | null {
  return readEditorSourceCookie() ?? null;
}

export function writeEditorSourceCookie(source: string, options?: EditorSourceCookieOptions): void {
  if (typeof document === 'undefined') return;
  document.cookie = serializeEditorSourceCookie(source, options);
  notifyEditorSourceListeners();
}
