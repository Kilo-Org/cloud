'use client';

import { useRef, type ComponentProps } from 'react';
import type { DialogContent } from '@/components/ui/dialog';

type DialogCloseAutoFocusHandler = NonNullable<
  ComponentProps<typeof DialogContent>['onCloseAutoFocus']
>;

export function useDialogFocusRestoration(onCloseAutoFocus?: DialogCloseAutoFocusHandler) {
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);

  return {
    onOpenAutoFocus: () => {
      const activeElement = document.activeElement;
      previouslyFocusedRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    },
    onCloseAutoFocus: (event: Parameters<DialogCloseAutoFocusHandler>[0]) => {
      onCloseAutoFocus?.(event);
      const previouslyFocused = previouslyFocusedRef.current;
      previouslyFocusedRef.current = null;
      if (event.defaultPrevented) return;
      if (!previouslyFocused?.isConnected) return;
      event.preventDefault();
      previouslyFocused.focus();
    },
  };
}
