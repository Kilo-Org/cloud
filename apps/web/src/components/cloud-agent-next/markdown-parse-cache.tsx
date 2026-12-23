'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Options } from 'react-markdown';

/**
 * Types are derived from react-markdown's public options so we can wrap the
 * parser unified installs without depending on undeclared transitive packages.
 */
export type MarkdownRemarkPlugin = Extract<
  NonNullable<Options['remarkPlugins']>[number],
  (...parameters: never[]) => unknown
>;

type MarkdownProcessor = ThisParameterType<MarkdownRemarkPlugin>;
type MarkdownParser = NonNullable<MarkdownProcessor['parser']>;
export type MarkdownParseTree = ReturnType<MarkdownParser>;

const DEFAULT_MARKDOWN_PARSE_CACHE_BOUNDS = {
  maxEntries: 128,
  maxSourceUnits: 2_097_152,
} as const;

export type MarkdownParseCacheBounds = {
  maxEntries: number;
  maxSourceUnits: number;
};

export type MarkdownParseCache = {
  get(source: string): MarkdownParseTree | undefined;
  set(source: string, tree: MarkdownParseTree): void;
  clear(): void;
  readonly size: number;
  readonly sourceUnits: number;
};

type CacheEntry = {
  sourceUnits: number;
  tree: MarkdownParseTree;
};

export function createMarkdownParseCache(
  bounds: MarkdownParseCacheBounds = DEFAULT_MARKDOWN_PARSE_CACHE_BOUNDS
): MarkdownParseCache {
  const entries = new Map<string, CacheEntry>();
  let sourceUnits = 0;

  return {
    get(source) {
      const entry = entries.get(source);
      if (!entry) return undefined;
      entries.delete(source);
      entries.set(source, entry);
      return entry.tree;
    },

    set(source, tree) {
      if (bounds.maxEntries <= 0) return;
      const incomingUnits = source.length;
      if (incomingUnits > bounds.maxSourceUnits) return;
      deepFreeze(tree);

      const previous = entries.get(source);
      if (previous) {
        entries.delete(source);
        sourceUnits -= previous.sourceUnits;
      }

      entries.set(source, { sourceUnits: incomingUnits, tree });
      sourceUnits += incomingUnits;

      while (entries.size > bounds.maxEntries || sourceUnits > bounds.maxSourceUnits) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (oldest) sourceUnits -= oldest.sourceUnits;
      }
    },

    clear() {
      entries.clear();
      sourceUnits = 0;
    },

    get size() {
      return entries.size;
    },

    get sourceUnits() {
      return sourceUnits;
    },
  };
}

function deepFreeze(tree: MarkdownParseTree): void {
  if (!tree || typeof tree !== 'object' || ArrayBuffer.isView(tree)) return;

  const visited = new WeakSet<object>();
  const stack: object[] = [tree];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (ArrayBuffer.isView(current) || visited.has(current)) continue;
    visited.add(current);

    if (!Object.isFrozen(current)) Object.freeze(current);
    for (const key of Object.keys(current)) {
      const value = (current as Record<string, unknown>)[key];
      if (value && typeof value === 'object' && !ArrayBuffer.isView(value) && !visited.has(value)) {
        stack.push(value);
      }
    }
  }
}

// Cached trees are deeply frozen on admission; downstream plugins treat them as read-only.
export function createMarkdownParseCachePlugin(cache: MarkdownParseCache): MarkdownRemarkPlugin {
  return function markdownParseCachePlugin(this: MarkdownProcessor) {
    const parser = this.parser;
    if (!parser) return;

    const cachedParser: MarkdownParser = (document, file) => {
      const cached = cache.get(document);
      if (cached) return cached;

      const tree = parser(document, file);
      cache.set(document, tree);
      return tree;
    };

    this.parser = cachedParser;
  };
}

const MarkdownParseCacheContext = createContext<MarkdownParseCache | null>(null);

export function MarkdownParseCacheProvider({ children }: { children: ReactNode }) {
  const [cache] = useState(createMarkdownParseCache);

  useEffect(() => () => cache.clear(), [cache]);

  return (
    <MarkdownParseCacheContext.Provider value={cache}>
      {children}
    </MarkdownParseCacheContext.Provider>
  );
}

export function useMarkdownParseCache(): MarkdownParseCache | null {
  return useContext(MarkdownParseCacheContext);
}
