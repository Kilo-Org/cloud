'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Input } from '@/components/ui/input';
import { Search, X, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface UserSearchInputProps {
  value: string;
  onChange: (value: string) => void;
  isLoading?: boolean;
  placeholder?: string;
  /** Forwarded to the underlying input so a visible <Label htmlFor> can bind to it. */
  id?: string;
  /**
   * Explicit accessible name. Only pass this when there is no visible
   * <Label htmlFor>, since aria-label overrides an associated label. When
   * neither is provided the placeholder is used as a last-resort name.
   */
  'aria-label'?: string;
  /** Forwarded to the input so helper text can be associated for screen readers. */
  'aria-describedby'?: string;
}

export function UserSearchInput({
  value,
  onChange,
  isLoading = false,
  placeholder = 'Search by email...',
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedby,
}: UserSearchInputProps) {
  // Don't let the placeholder fall back into aria-label when the input is
  // bound to a visible <Label htmlFor id> — that would override the visible
  // label's text as the accessible name.
  const resolvedAriaLabel = ariaLabel ?? (id ? undefined : placeholder);
  const [localValue, setLocalValue] = useState(value);
  // Values already emitted via onChange whose prop echo hasn't arrived yet.
  // While an emit is in flight (e.g. async router.push), prop updates echoing an
  // earlier emit must not overwrite newer local keystrokes.
  const pendingEmissionsRef = useRef<string[]>([]);

  const emitChange = useCallback(
    (nextValue: string) => {
      // The prop already reflects this value, so the parent may skip the
      // navigation (e.g. during an in-flight push) and never echo it back.
      // Recording it as pending would leave local and prop values diverged.
      if (nextValue === value) return;
      const pending = pendingEmissionsRef.current;
      if (!pending.includes(nextValue)) {
        pending.push(nextValue);
        if (pending.length > 16) pending.shift();
      }
      onChange(nextValue);
    },
    [onChange, value]
  );

  // Update local value when the prop changes externally. Prop updates that
  // match a value we emitted are echoes of our own edits and are ignored so
  // in-flight keystrokes aren't discarded.
  useEffect(() => {
    const pending = pendingEmissionsRef.current;
    const echoIndex = pending.indexOf(value);
    if (echoIndex !== -1) {
      pending.splice(0, echoIndex + 1);
      return;
    }
    pending.length = 0;
    setLocalValue(value);
  }, [value]);

  // Debounced onChange handler
  useEffect(() => {
    if (localValue === value) return;
    if (pendingEmissionsRef.current.includes(localValue)) return;
    const timer = setTimeout(() => {
      emitChange(localValue);
    }, 500);

    return () => clearTimeout(timer);
  }, [localValue, value, emitChange]);

  const handleClear = useCallback(() => {
    setLocalValue('');
    emitChange('');
  }, [emitChange]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        handleClear();
      }
    },
    [handleClear]
  );

  return (
    <div className="relative">
      <div className="relative">
        <Search className="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2" />
        <Input
          id={id}
          type="text"
          placeholder={placeholder}
          aria-label={resolvedAriaLabel}
          aria-describedby={ariaDescribedby}
          value={localValue}
          onChange={e => setLocalValue(e.target.value)}
          onKeyDown={handleKeyDown}
          className="pr-10 pl-9"
        />
        <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-1">
          {isLoading && <Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />}
          {localValue && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleClear}
              className="hover:bg-muted h-7 w-7 p-0"
              aria-label="Clear search"
            >
              <X className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
