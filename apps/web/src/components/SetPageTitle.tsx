'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { usePageTitle } from '@/contexts/PageTitleContext';

type ReactElementLike = {
  $$typeof: unknown;
  type: unknown;
  key: unknown;
  props: Record<string, unknown>;
};

function isReactElementLike(value: unknown): value is ReactElementLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    'type' in value &&
    'props' in value
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function areNodesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
      if (!areNodesEqual(a[index], b[index])) return false;
    }
    return true;
  }
  if (isReactElementLike(a) || isReactElementLike(b)) {
    if (!isReactElementLike(a) || !isReactElementLike(b)) return false;
    if (a.$$typeof !== b.$$typeof || a.type !== b.type || a.key !== b.key) return false;
    return areNodesEqual(a.props, b.props);
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !areNodesEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function SetPageTitle({
  title,
  subtitle,
  icon,
  children,
}: {
  title: string;
  subtitle?: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
}) {
  const { setTitle, setSubtitle, setIcon, setExtras } = usePageTitle();
  const previous = useRef<{ subtitle: ReactNode; icon: ReactNode; extras: ReactNode }>({
    subtitle: null,
    icon: null,
    extras: null,
  });

  useEffect(() => {
    setTitle(title);
  }, [title, setTitle]);

  useEffect(() => {
    const next = subtitle ?? null;
    if (!areNodesEqual(previous.current.subtitle, next)) {
      previous.current.subtitle = next;
      setSubtitle(next);
    }
  }, [subtitle, setSubtitle]);

  useEffect(() => {
    const next = icon ?? null;
    if (!areNodesEqual(previous.current.icon, next)) {
      previous.current.icon = next;
      setIcon(next);
    }
  }, [icon, setIcon]);

  useEffect(() => {
    const next = children ?? null;
    if (!areNodesEqual(previous.current.extras, next)) {
      previous.current.extras = next;
      setExtras(next);
    }
  }, [children, setExtras]);

  useEffect(() => {
    return () => {
      previous.current.subtitle = null;
      previous.current.icon = null;
      previous.current.extras = null;
      setTitle('');
      setSubtitle(null);
      setIcon(null);
      setExtras(null);
    };
  }, [setTitle, setSubtitle, setIcon, setExtras]);

  return null;
}
