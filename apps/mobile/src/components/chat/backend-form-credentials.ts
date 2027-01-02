import { type RefObject, useCallback, useRef, useState } from 'react';

import { type StoredChatBackend } from '@/lib/chat/backend-store';
import { normalizeBackendUrl } from '@/lib/chat/backend-url';

import { type BackendFormFields } from './backend-form-state';

/**
 * Who owns a credential field's text. The fields are uncontrolled, so this is
 * the one place their value lives:
 *
 * - `saved`: the field shows the credential the backend was saved with.
 * - `typed`: the person typed `text` for the endpoint the URL named then (null
 *   while it named none).
 * - `retargeted`: the field was cleared because the URL left the endpoint that
 *   value belonged to.
 */
type CredentialField =
  | { readonly kind: 'saved' }
  | { readonly kind: 'typed'; readonly text: string; readonly endpoint: string | null }
  | { readonly kind: 'retargeted' };

type SavedCredentials = {
  readonly apiKey: string;
  readonly headers: string;
  readonly endpoint: string | null;
};

type CredentialKeys = {
  readonly apiKey: number;
  readonly headers: number;
};

type RetargetedField = {
  readonly field: CredentialField;
  readonly remount: boolean;
};

function endpointOf(url: string): string | null {
  try {
    return normalizeBackendUrl(url, true);
  } catch {
    return null;
  }
}

function textOf(field: CredentialField, saved: string, cleared: string): string {
  switch (field.kind) {
    case 'saved': {
      return saved;
    }
    case 'typed': {
      return field.text;
    }
    case 'retargeted': {
      return cleared;
    }
    default: {
      return cleared;
    }
  }
}

/**
 * What a credential field becomes when the URL names `endpoint`, and whether
 * the uncontrolled field has to be mounted again for the new text to show.
 *
 * A value belongs to the endpoint the URL named when it was typed; the saved
 * value belongs to the saved endpoint. A URL that names another endpoint clears
 * the field rather than carrying a value to a server it was not entered for.
 * The saved endpoint brings a retargeted value back. A value typed while the
 * URL named nothing stays unbound until `bind` names the endpoint.
 */
function retargetField(
  field: CredentialField,
  values: {
    readonly saved: string;
    readonly cleared: string;
    readonly savedEndpoint: string | null;
    readonly endpoint: string | null;
  }
): RetargetedField {
  const { saved, cleared, savedEndpoint, endpoint } = values;
  if (field.kind === 'typed') {
    if (field.endpoint === null || field.endpoint === endpoint) {
      return { field, remount: false };
    }
    return { field: { kind: 'retargeted' }, remount: field.text !== cleared };
  }
  if (field.kind === 'retargeted') {
    if (endpoint !== null && endpoint === savedEndpoint) {
      return { field: { kind: 'saved' }, remount: saved !== cleared };
    }
    return { field, remount: false };
  }
  if (endpoint === savedEndpoint) {
    return { field, remount: false };
  }
  return { field: { kind: 'retargeted' }, remount: saved !== cleared };
}

/**
 * Keeps the backend form's API key and custom headers bound to the endpoint
 * they were entered for, so editing the URL never carries credentials to a
 * different server and never leaves them visible in an uncontrolled field.
 */
export function useBackendCredentials(
  fields: RefObject<BackendFormFields>,
  backend: StoredChatBackend | undefined
) {
  const [saved] = useState<SavedCredentials>(() => ({
    apiKey: backend?.apiKey ?? '',
    headers: JSON.stringify(backend?.headers ?? {}, null, 2),
    endpoint: endpointOf(backend?.baseUrl ?? ''),
  }));
  const apiKeyField = useRef<CredentialField>({ kind: 'saved' });
  const headersField = useRef<CredentialField>({ kind: 'saved' });
  const [keys, setKeys] = useState<CredentialKeys>({ apiKey: 0, headers: 0 });

  const retarget = useCallback(
    (nextBaseUrl: string) => {
      const endpoint = endpointOf(nextBaseUrl);
      const apiKey = retargetField(apiKeyField.current, {
        saved: saved.apiKey,
        cleared: '',
        savedEndpoint: saved.endpoint,
        endpoint,
      });
      const headers = retargetField(headersField.current, {
        saved: saved.headers,
        cleared: '{}',
        savedEndpoint: saved.endpoint,
        endpoint,
      });
      apiKeyField.current = apiKey.field;
      headersField.current = headers.field;
      fields.current.apiKey = textOf(apiKey.field, saved.apiKey, '');
      fields.current.headers = textOf(headers.field, saved.headers, '{}');
      if (apiKey.remount || headers.remount) {
        setKeys(current => ({
          apiKey: current.apiKey + (apiKey.remount ? 1 : 0),
          headers: current.headers + (headers.remount ? 1 : 0),
        }));
      }
    },
    [fields, saved]
  );

  const handleBind = useCallback(() => {
    const endpoint = endpointOf(fields.current.baseUrl);
    if (apiKeyField.current.kind === 'typed' && apiKeyField.current.endpoint === null) {
      apiKeyField.current = { ...apiKeyField.current, endpoint };
    }
    if (headersField.current.kind === 'typed' && headersField.current.endpoint === null) {
      headersField.current = { ...headersField.current, endpoint };
    }
  }, [fields]);

  const setApiKey = useCallback(
    (text: string) => {
      fields.current.apiKey = text;
      apiKeyField.current = {
        kind: 'typed',
        text,
        endpoint: endpointOf(fields.current.baseUrl),
      };
    },
    [fields]
  );

  const setHeaders = useCallback(
    (text: string) => {
      fields.current.headers = text;
      headersField.current = {
        kind: 'typed',
        text,
        endpoint: endpointOf(fields.current.baseUrl),
      };
    },
    [fields]
  );

  return { keys, retarget, handleBind, setApiKey, setHeaders };
}
