'use client';

import { Editor } from '@/components/monaco/monaco-react';
import { cn } from '@/lib/utils';

type JsonConfigEditorProps = {
  value: string;
  onChange: (value: string) => void;
  height: string;
  ariaLabel: string;
  className?: string;
};

export function JsonConfigEditor({
  value,
  onChange,
  height,
  ariaLabel,
  className,
}: JsonConfigEditorProps) {
  return (
    <div className={cn('border-input overflow-hidden rounded-md border', className)}>
      <Editor
        height={height}
        defaultLanguage="json"
        value={value}
        onChange={newValue => onChange(newValue ?? '')}
        theme="vs-dark"
        options={{
          minimap: { enabled: false },
          fontSize: 13,
          lineNumbers: 'on',
          scrollBeyondLastLine: false,
          scrollbar: { alwaysConsumeMouseWheel: false },
          automaticLayout: true,
          tabSize: 2,
          formatOnPaste: true,
          // Word suggestions draw from every open JSON editor, so they could offer a
          // credential while editing a definition that is stored in plain text.
          suggest: { showWords: false },
          ariaLabel,
        }}
      />
    </div>
  );
}
