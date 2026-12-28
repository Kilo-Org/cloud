'use client';

import { Copy, Check } from 'lucide-react';
import { useCopyToClipboard } from './useCopyToClipboard';

type CopyTextButtonProps = {
  text: string;
  className?: string;
  showText?: boolean;
  /** Replaces the default tooltip when the copied text is not the whole value. */
  description?: string;
};

export function CopyTextButton({
  text,
  className = '',
  showText = false,
  description,
}: CopyTextButtonProps) {
  const { copied, copy } = useCopyToClipboard();

  const handleCopy = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    await copy(text);
  };

  return (
    <button
      onClick={handleCopy}
      className={`inline-flex items-center gap-1 rounded p-1 transition-all duration-200 hover:bg-gray-100 focus:ring-2 focus:ring-blue-500 focus:ring-offset-1 focus:outline-none ${className}`}
      title={copied ? 'Copied!' : (description ?? `Copy '${text}' to clipboard`)}
    >
      <div className={`transition-all duration-200 ${copied ? 'scale-110' : 'scale-100'}`}>
        {copied ? (
          <Check className="h-4 w-4 text-green-600" />
        ) : (
          <Copy className="h-4 w-4 text-gray-500 hover:text-gray-700" />
        )}
      </div>
      {showText && (
        <span className="text-muted-foreground text-sm">{copied ? 'Copied!' : 'Copy'}</span>
      )}
    </button>
  );
}
