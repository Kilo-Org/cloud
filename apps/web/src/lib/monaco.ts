import Editor, { DiffEditor, loader } from '@monaco-editor/react';
import type { DiffEditorProps, EditorProps } from '@monaco-editor/react';

// @monaco-editor/react loads Monaco and its workers from jsDelivr unless the
// loader points at the local assets copied into public/monaco-editor/vs.
loader.config({ paths: { vs: '/monaco-editor/vs' } });

export { DiffEditor, Editor };
export type { DiffEditorProps, EditorProps };
