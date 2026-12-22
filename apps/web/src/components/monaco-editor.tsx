'use client';

import { Editor, DiffEditor, loader } from '@monaco-editor/react';
import type { DiffEditorProps, DiffOnMount, EditorProps } from '@monaco-editor/react';
import { MONACO_VS_PATH } from '@/lib/monaco-assets';

loader.config({ paths: { vs: MONACO_VS_PATH } });

export { Editor, DiffEditor };
export type { DiffEditorProps, DiffOnMount, EditorProps };
