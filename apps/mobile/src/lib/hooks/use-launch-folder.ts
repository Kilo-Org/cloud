import { useState } from 'react';

/**
 * The relative launch folder the folder picker confirmed (`""` = the launch
 * directory). A folder choice belongs to one instance's launch directory:
 * switching connection (or back to Cloud Agent) discards it so a stale
 * relative path never rides a different launch directory.
 */
export function useLaunchFolder(
  connectionId: string | undefined
): readonly [folderPath: string, setFolderPath: (next: string) => void] {
  const [state, setState] = useState<{ connectionId: string | undefined; folderPath: string }>(
    () => ({ connectionId, folderPath: '' })
  );
  if (state.connectionId !== connectionId) {
    setState({ connectionId, folderPath: '' });
  }
  const folderPath = state.connectionId === connectionId ? state.folderPath : '';

  const setFolderPath = (next: string) => {
    setState({ connectionId, folderPath: next });
  };

  return [folderPath, setFolderPath] as const;
}
