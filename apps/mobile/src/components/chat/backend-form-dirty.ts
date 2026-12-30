import { type RefObject, useCallback, useEffect, useRef } from 'react';

import { type BackendFormFields, type BackendModelFields } from './backend-form-state';

function areModelFieldsEqual(current: BackendModelFields, initial: BackendModelFields): boolean {
  return (
    current.key === initial.key &&
    current.id === initial.id &&
    current.name === initial.name &&
    current.contextWindow === initial.contextWindow &&
    current.maxOutputTokens === initial.maxOutputTokens &&
    current.tools === initial.tools &&
    current.images === initial.images &&
    current.reasoning === initial.reasoning
  );
}

export function areModelListsEqual(
  current: readonly BackendModelFields[],
  initial: readonly BackendModelFields[]
): boolean {
  if (current.length !== initial.length) {
    return false;
  }
  for (let index = 0; index < current.length; index += 1) {
    const currentModel = current[index];
    const initialModel = initial[index];
    if (
      currentModel === undefined ||
      initialModel === undefined ||
      !areModelFieldsEqual(currentModel, initialModel)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Report whether a backend form's fields differ from what it opened with.
 *
 * The fields are uncontrolled, so a render cannot see a change: every handler
 * writes the ref and then calls the returned reporter. Comparing against the
 * values captured at mount also clears the flag when an edit is undone, so a
 * sheet only asks before a Change or Android Back that really drops work.
 */
export function useBackendFormDirty(
  fields: RefObject<BackendFormFields>,
  onDirtyChange: ((dirty: boolean) => void) | undefined
): () => void {
  // Lazily copy the opening fields once. Copy each model row too: later row
  // edits mutate the live row in place and must not rewrite this snapshot.
  const opened = useRef<BackendFormFields | null>(null);
  opened.current ??= {
    ...fields.current,
    models: fields.current.models.map(model => ({ ...model })),
  };
  const onDirtyChangeRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange;
  }, [onDirtyChange]);

  return useCallback(() => {
    const current = fields.current;
    const initial = opened.current;
    if (initial === null) {
      return;
    }
    onDirtyChangeRef.current?.(
      current.name !== initial.name ||
        current.baseUrl !== initial.baseUrl ||
        current.apiKey !== initial.apiKey ||
        current.headers !== initial.headers ||
        current.apiKind !== initial.apiKind ||
        current.completionTokenField !== initial.completionTokenField ||
        !areModelListsEqual(current.models, initial.models)
    );
  }, [fields]);
}
