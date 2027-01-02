'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { deepStrict } from '@/lib/zod/deep-strict';
import { formatZodError } from '@/lib/zod/format-zod-error';
import type { z } from 'zod';

export type JsonConfigParseResult<T> = { config: T } | { error: string };

export type JsonConfigParser<T> = (json: string) => JsonConfigParseResult<T>;

export function formatJsonConfig(config: unknown): string {
  return JSON.stringify(config, null, 2);
}

export function createJsonConfigParser<T>(schema: z.ZodType<T>): JsonConfigParser<T> {
  const strictSchema = deepStrict(schema);
  return json => {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch {
      return { error: 'Invalid JSON syntax' };
    }
    const strict = strictSchema.safeParse(raw);
    if (!strict.success) return { error: formatZodError(strict.error) };
    const result = schema.safeParse(raw);
    if (!result.success) return { error: formatZodError(result.error) };
    return { config: result.data };
  };
}

export function useJsonConfigDraft<T>({
  saved,
  fallback,
  parse,
}: {
  saved: T | null | undefined;
  fallback: T;
  parse: JsonConfigParser<T>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const json = draft ?? formatJsonConfig(saved ?? fallback);
  const hasChanges = draft !== null;

  function handleChange(value: string) {
    setDraft(value);
    setValidationError(null);
  }

  function reset() {
    setDraft(null);
    setValidationError(null);
  }

  function parseForSave(): T | null {
    const parsed = parse(json);
    if ('error' in parsed) {
      setValidationError(parsed.error);
      return null;
    }
    return parsed.config;
  }

  return { json, hasChanges, validationError, handleChange, reset, parseForSave };
}

export function GatewayConfigLoadError({
  resource,
  error,
  onRetry,
}: {
  resource: string;
  error: unknown;
  onRetry: () => void;
}) {
  const message =
    error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : null;
  return (
    <div className="flex flex-col items-start gap-2 py-8 text-sm" role="alert">
      <p className="text-destructive">
        Could not load {resource}
        {message ? `: ${message}` : '.'}
      </p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
