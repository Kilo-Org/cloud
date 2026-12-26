'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

function copyWithTextarea(text: string): boolean {
  const textArea = document.createElement('textarea');
  textArea.value = text;
  textArea.style.position = 'fixed';
  textArea.style.opacity = '0';
  document.body.appendChild(textArea);
  try {
    textArea.focus();
    textArea.select();
    return document.execCommand('copy');
  } catch (error) {
    console.error('Fallback copy failed:', error);
    return false;
  } finally {
    document.body.removeChild(textArea);
  }
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false);
  }

  // Run the fallback synchronously when the clipboard API is unavailable so the
  // browser's user-gesture context is preserved.
  if (!navigator.clipboard?.writeText) {
    return Promise.resolve(copyWithTextarea(text));
  }

  return navigator.clipboard.writeText(text).then(
    () => true,
    () => copyWithTextarea(text)
  );
}

export function useCopyToClipboard() {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = useCallback(async (text: string) => {
    const succeeded = await copyTextToClipboard(text);
    if (succeeded && mountedRef.current) {
      setCopied(true);
    }
  }, []);

  return { copied, copy };
}
