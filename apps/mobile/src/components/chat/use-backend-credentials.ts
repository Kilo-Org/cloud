import { type RefObject, useCallback, useRef, useState } from 'react';

import { normalizeBackendUrl } from '@/lib/chat/backend-url';

import { type BackendFormFields } from './backend-form-state';

const EMPTY_HEADERS = '{}';

/** The normalized API root a URL text names, or null when it names none. */
function endpointOf(url: string): string | null {
  try {
    return normalizeBackendUrl(url, true);
  } catch {
    return null;
  }
}

/**
 * Which endpoint the API key and custom headers belong to:
 *
 * - `saved`: the values the form opened with, owned by the saved endpoint.
 * - `typed`: values entered for `endpoint`, or unbound while it is null.
 * - `retargeted`: values were cleared because the URL left their endpoint.
 */
type CredentialOwnership =
  | { readonly kind: 'saved' }
  | { readonly kind: 'typed'; readonly endpoint: string | null }
  | { readonly kind: 'retargeted' };

/**
 * Keeps the API key and custom headers bound to the API root they were entered
 * for. Editing the URL to another endpoint clears both fields and bumps a shared
 * key so their uncontrolled inputs (and the headers reveal state) remount empty;
 * returning to the saved endpoint restores the saved values. Respelling the same
 * endpoint and repeated edits after a retarget leave the mounted fields alone.
 */
export function useBackendCredentials(fields: RefObject<BackendFormFields>) {
  const saved = useRef<{
    readonly apiKey: string;
    readonly headers: string;
    readonly endpoint: string | null;
  } | null>(null);
  const savedCredentials = saved.current ?? {
    apiKey: fields.current.apiKey,
    headers: fields.current.headers,
    endpoint: endpointOf(fields.current.baseUrl),
  };
  saved.current = savedCredentials;
  const savedApiKey = savedCredentials.apiKey;
  const savedHeaders = savedCredentials.headers;
  const savedEndpoint = savedCredentials.endpoint;
  const hasSavedCredentials = savedApiKey !== '' || savedHeaders !== EMPTY_HEADERS;
  const ownership = useRef<CredentialOwnership>({ kind: 'saved' });
  const [credentialKey, setCredentialKey] = useState(0);

  const retarget = useCallback(
    (baseUrl: string) => {
      const current = ownership.current;
      const endpoint = endpointOf(baseUrl);
      if (current.kind === 'typed') {
        if (current.endpoint === null || current.endpoint === endpoint) {
          return;
        }
        ownership.current = { kind: 'retargeted' };
        fields.current.apiKey = '';
        fields.current.headers = EMPTY_HEADERS;
        setCredentialKey(key => key + 1);
        return;
      }
      if (current.kind === 'retargeted') {
        if (endpoint !== null && endpoint === savedEndpoint && hasSavedCredentials) {
          ownership.current = { kind: 'saved' };
          fields.current.apiKey = savedApiKey;
          fields.current.headers = savedHeaders;
          setCredentialKey(key => key + 1);
        }
        return;
      }
      if (endpoint === savedEndpoint || !hasSavedCredentials) {
        return;
      }
      ownership.current = { kind: 'retargeted' };
      fields.current.apiKey = '';
      fields.current.headers = EMPTY_HEADERS;
      setCredentialKey(key => key + 1);
    },
    [fields, savedEndpoint, savedApiKey, savedHeaders, hasSavedCredentials]
  );

  const bind = useCallback(() => {
    const current = ownership.current;
    if (current.kind === 'typed' && current.endpoint === null) {
      ownership.current = { kind: 'typed', endpoint: endpointOf(fields.current.baseUrl) };
    }
  }, [fields]);

  const markTyped = useCallback(() => {
    ownership.current = { kind: 'typed', endpoint: endpointOf(fields.current.baseUrl) };
  }, [fields]);

  return { credentialKey, retarget, bind, markTyped };
}
