'use client';

import { useEffect, type CSSProperties } from 'react';
import type { ToasterProps } from 'sonner';
import { Toaster as Sonner } from 'sonner';

const TOAST_WIDTH = 356;
const TOAST_VIEWPORT_OFFSET = 24;
const TOAST_DRAWER_INSET = '--toast-drawer-inset';

export function useDrawerToastOffset(drawerInset: number) {
  useEffect(() => {
    if (drawerInset <= 0) return;
    const availableSpace = window.matchMedia(
      `(min-width: ${drawerInset + TOAST_WIDTH + 2 * TOAST_VIEWPORT_OFFSET}px)`
    );
    const rootStyle = document.documentElement.style;
    const update = () => {
      if (availableSpace.matches) rootStyle.setProperty(TOAST_DRAWER_INSET, `${drawerInset}px`);
      else rootStyle.removeProperty(TOAST_DRAWER_INSET);
    };
    update();
    availableSpace.addEventListener('change', update);
    return () => {
      availableSpace.removeEventListener('change', update);
      rootStyle.removeProperty(TOAST_DRAWER_INSET);
    };
  }, [drawerInset]);
}

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="dark"
      className="toaster group"
      offset={{ right: `calc(var(${TOAST_DRAWER_INSET}, 0px) + ${TOAST_VIEWPORT_OFFSET}px)` }}
      style={
        {
          '--width': `${TOAST_WIDTH}px`,
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
        } as CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
