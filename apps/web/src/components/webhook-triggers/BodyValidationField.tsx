'use client';

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  webhookBodySchema,
  WEBHOOK_BODY_SCHEMA_EXAMPLE,
  type WebhookBodySchema,
} from '@kilocode/worker-utils/webhook-body-validation';

type Props = {
  initialSchema?: WebhookBodySchema | null;
  resetKey?: number;
  disabled?: boolean;
  onChange: (schema: WebhookBodySchema | null, valid: boolean) => void;
};

export type BodyValidationFieldResult = {
  schema: WebhookBodySchema | null;
  valid: boolean;
};

export type BodyValidationFieldHandle = {
  flush: () => BodyValidationFieldResult;
};

export const BODY_VALIDATION_DEBOUNCE_MS = 300;

const exampleText = JSON.stringify(WEBHOOK_BODY_SCHEMA_EXAMPLE, null, 2);

function serializeSchema(schema: WebhookBodySchema | null | undefined) {
  return schema ? JSON.stringify(schema, null, 2) : exampleText;
}

export const BodyValidationField = forwardRef<BodyValidationFieldHandle, Props>(
  function BodyValidationField({ initialSchema, resetKey, disabled, onChange }, ref) {
    const [enabled, setEnabled] = useState(initialSchema != null);
    const [text, setText] = useState(() => serializeSchema(initialSchema));
    const [error, setError] = useState<string | null>(null);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pendingRef = useRef(false);
    const textRef = useRef(text);
    const enabledRef = useRef(enabled);
    const onChangeRef = useRef(onChange);
    const previousInitialSchemaRef = useRef(initialSchema);
    const previousResetKeyRef = useRef(resetKey);

    useEffect(() => {
      onChangeRef.current = onChange;
    }, [onChange]);

    const clearTimer = useCallback(() => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }, []);

    const validate = useCallback(
      (nextText: string, nextEnabled: boolean): BodyValidationFieldResult => {
        clearTimer();
        pendingRef.current = false;
        if (!nextEnabled) {
          setError(null);
          onChangeRef.current(null, true);
          return { schema: null, valid: true };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(nextText);
        } catch {
          setError('Enter a valid JSON schema object.');
          onChangeRef.current(null, false);
          return { schema: null, valid: false };
        }
        const result = webhookBodySchema.safeParse(parsed);
        if (!result.success) {
          const issue = result.error.issues[0];
          setError(`${issue?.path.join('.') || 'Schema'}: ${issue?.message || 'Invalid schema'}`);
          onChangeRef.current(null, false);
          return { schema: null, valid: false };
        }
        setError(null);
        onChangeRef.current(result.data, true);
        return { schema: result.data, valid: true };
      },
      [clearTimer]
    );

    const scheduleValidation = useCallback(
      (nextText: string) => {
        clearTimer();
        pendingRef.current = true;
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          validate(nextText, true);
        }, BODY_VALIDATION_DEBOUNCE_MS);
      },
      [clearTimer, validate]
    );

    useEffect(() => {
      if (resetKey !== undefined) {
        if (previousResetKeyRef.current === resetKey) return;
        previousResetKeyRef.current = resetKey;
      } else {
        if (previousInitialSchemaRef.current === initialSchema) return;
      }
      previousInitialSchemaRef.current = initialSchema;
      clearTimer();
      pendingRef.current = false;
      const nextEnabled = initialSchema != null;
      const nextText = serializeSchema(initialSchema);
      enabledRef.current = nextEnabled;
      textRef.current = nextText;
      setEnabled(nextEnabled);
      setText(nextText);
      setError(null);
    }, [initialSchema, resetKey, clearTimer]);

    useEffect(() => {
      return () => {
        clearTimer();
      };
    }, [clearTimer]);

    useImperativeHandle(
      ref,
      () => ({
        flush: () => validate(textRef.current, enabledRef.current),
      }),
      [validate]
    );

    return (
      <div className="min-w-0 space-y-2">
        <Label htmlFor="bodyValidationEnabled" className="flex min-h-11 items-center gap-2">
          <Checkbox
            id="bodyValidationEnabled"
            checked={enabled}
            disabled={disabled}
            onCheckedChange={checked => {
              enabledRef.current = checked;
              setEnabled(checked);
              clearTimer();
              pendingRef.current = false;
              if (!checked) {
                setError(null);
                onChangeRef.current(null, true);
                return;
              }
              validate(textRef.current, true);
            }}
          />
          Validate request body
        </Label>
        <p id="bodySchemaHelp" className="text-muted-foreground max-w-prose text-xs">
          Reject invalid JSON and payloads that do not match this schema before the agent runs.
        </p>
        {enabled && (
          <div className="space-y-2">
            <p className="text-muted-foreground max-w-prose text-xs">
              Use const for a fixed URL or enum for a short list. Supports types, nested properties
              and items, required fields, additionalProperties, number ranges, length limits,
              pattern, allOf, anyOf, oneOf and not. Patterns use standard regular expressions.
              References and other keywords are not supported.
            </p>
            <Label htmlFor="bodySchema">JSON Schema</Label>
            <Textarea
              id="bodySchema"
              value={text}
              rows={12}
              maxLength={32768}
              spellCheck={false}
              disabled={disabled}
              className="w-full min-w-0 font-mono text-xs"
              aria-describedby={error ? 'bodySchemaHelp bodySchemaError' : 'bodySchemaHelp'}
              aria-invalid={!!error}
              onChange={event => {
                const nextText = event.target.value;
                textRef.current = nextText;
                setText(nextText);
                if (enabledRef.current) {
                  scheduleValidation(nextText);
                }
              }}
              onBlur={() => {
                if (pendingRef.current) {
                  validate(textRef.current, enabledRef.current);
                }
              }}
            />
            {error && (
              <p id="bodySchemaError" role="alert" className="text-destructive text-xs">
                {error}
              </p>
            )}
          </div>
        )}
      </div>
    );
  }
);
