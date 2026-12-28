'use client';

import React from 'react';
import { useCopyToClipboard } from './useCopyToClipboard';

export const CopyJsonButton: React.FC<{ rawData: object }> = ({ rawData }) => {
  const { copied, copy } = useCopyToClipboard();

  const handleCopy = () => {
    void copy(JSON.stringify(rawData, null, 2));
  };

  return (
    <button
      className="flex items-center justify-center rounded border border-gray-300 bg-gray-100 px-2 py-1 text-xs transition-colors hover:bg-gray-200"
      onClick={handleCopy}
      title={copied ? 'JSON Copied!' : 'Copy as JSON for test cases'}
    >
      {copied ? (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-green-600"
        >
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      ) : (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-muted-foreground"
        >
          <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
        </svg>
      )}
      <span className="ml-1">JSON</span>
    </button>
  );
};
