'use client';

import { createContext, useContext, useState, useCallback, type ReactNode } from 'react';

type PageTitleContextValue = {
  title: string;
  subtitle: ReactNode;
  icon: ReactNode;
  extras: ReactNode;
  /** Right-aligned topbar controls. Independent of the title, so a page can set one without the other. */
  actions: ReactNode;
  setTitle: (title: string) => void;
  setSubtitle: (subtitle: ReactNode) => void;
  setIcon: (icon: ReactNode) => void;
  setExtras: (extras: ReactNode) => void;
  setActions: (actions: ReactNode) => void;
};

const PageTitleContext = createContext<PageTitleContextValue | undefined>(undefined);

export function PageTitleProvider({ children }: { children: ReactNode }) {
  const [title, setTitleState] = useState('');
  const [subtitle, setSubtitleState] = useState<ReactNode>(null);
  const [icon, setIconState] = useState<ReactNode>(null);
  const [extras, setExtrasState] = useState<ReactNode>(null);
  const [actions, setActionsState] = useState<ReactNode>(null);
  const setTitle = useCallback((next: string) => setTitleState(next), []);
  const setSubtitle = useCallback((next: ReactNode) => setSubtitleState(next), []);
  const setIcon = useCallback((next: ReactNode) => setIconState(next), []);
  const setExtras = useCallback((next: ReactNode) => setExtrasState(next), []);
  const setActions = useCallback((next: ReactNode) => setActionsState(next), []);
  return (
    <PageTitleContext.Provider
      value={{
        title,
        subtitle,
        icon,
        extras,
        actions,
        setTitle,
        setSubtitle,
        setIcon,
        setExtras,
        setActions,
      }}
    >
      {children}
    </PageTitleContext.Provider>
  );
}

export function usePageTitle() {
  const ctx = useContext(PageTitleContext);
  if (!ctx) {
    throw new Error('usePageTitle must be used within a PageTitleProvider');
  }
  return ctx;
}
