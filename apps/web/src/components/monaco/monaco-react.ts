import Editor, { DiffEditor, loader } from '@monaco-editor/react';

export const MONACO_VS_PATH = '/monaco-editor/0.55.1/vs';

// Without this, @monaco-editor/react loads Monaco from cdn.jsdelivr.net. Import the
// editors from this module, never from the package, so the path is always configured.
loader.config({ paths: { vs: MONACO_VS_PATH } });

export { DiffEditor, Editor };
