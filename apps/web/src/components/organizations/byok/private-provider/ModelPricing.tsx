'use client';

import { Plus, Trash2 } from 'lucide-react';
import { MAX_MODEL_PRICING_TIERS } from '@kilocode/db/schema-types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { editTier, type PriceDraft } from '@/lib/byok/private-model-pricing';
import { FieldHint } from './fields';

const fields = [
  ['input', 'Input'],
  ['output', 'Output'],
  ['cache_read', 'Cache read'],
  ['cache_write', 'Cache write'],
  ['reasoning', 'Reasoning'],
] as const;

const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function ModelPricing({
  id,
  tiers,
  onChange,
  error,
}: {
  id: string;
  tiers: PriceDraft[];
  onChange: (tiers: PriceDraft[]) => void;
  error?: { path: PropertyKey[] };
}) {
  const update = (index: number, changes: Partial<PriceDraft>) =>
    onChange(tiers.map((tier, i) => (index === i ? { ...tier, ...changes } : tier)));
  const errorId = `${id}-error`;
  return (
    <section aria-labelledby={id} className="space-y-3 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={id} className="type-label">
          Upstream pricing{' '}
          <span className="text-muted-foreground font-normal">· USD per million tokens</span>
        </h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={tiers.length >= MAX_MODEL_PRICING_TIERS}
          onClick={() => onChange([...tiers, { ...editTier(), start: tiers.length ? '' : '0' }])}
        >
          <Plus />
          {tiers.length ? 'Add tier' : 'Add pricing'}
        </Button>
      </div>
      <FieldHint>
        Optional. Estimates what you pay the provider. Kilo credits are not charged.
        {tiers.length >= MAX_MODEL_PRICING_TIERS &&
          ` Maximum of ${MAX_MODEL_PRICING_TIERS} tiers reached.`}
      </FieldHint>
      {tiers.map((tier, index) => {
        const prefix = `${id}-${index}`;
        const invalid = (field: string) => error?.path[0] === index && error.path.at(-1) === field;
        return (
          <fieldset key={index} className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              {index === 0 ? (
                <span className="text-sm font-medium">Base rates</span>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <Label htmlFor={`${prefix}-start`}>From</Label>
                  <Input
                    id={`${prefix}-start`}
                    inputMode="numeric"
                    className="h-8 w-28 tabular-nums"
                    value={tier.start}
                    aria-invalid={invalid('start_context_length')}
                    aria-describedby={invalid('start_context_length') ? errorId : undefined}
                    onChange={e => update(index, { start: e.target.value })}
                  />
                  <span className="text-muted-foreground text-xs">input tokens</span>
                </div>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={index ? `Remove tier ${index + 1}` : 'Remove pricing'}
                onClick={() => onChange(index === 0 ? [] : tiers.filter((_, i) => i !== index))}
              >
                <Trash2 />
                {index ? 'Remove tier' : 'Remove pricing'}
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
              {fields.map(([key, label]) => (
                <div className="min-w-0 space-y-1.5" key={key}>
                  <Label className="text-xs" htmlFor={`${prefix}-${key}`}>
                    {label}
                  </Label>
                  <Input
                    id={`${prefix}-${key}`}
                    inputMode="decimal"
                    className="h-9 tabular-nums"
                    value={tier[key]}
                    aria-invalid={invalid(key)}
                    aria-describedby={invalid(key) ? errorId : undefined}
                    placeholder={
                      key === 'input' || key === 'output'
                        ? 'Required'
                        : key === 'reasoning'
                          ? 'Output'
                          : 'Input'
                    }
                    onChange={e => update(index, { [key]: e.target.value })}
                  />
                </div>
              ))}
            </div>
            {tier.windows?.map((window, i) => (
              <div
                key={i}
                className="text-muted-foreground flex items-center justify-between gap-2 text-xs tabular-nums"
              >
                <span>
                  {window.days.length === 7
                    ? 'Daily'
                    : window.days.map(day => days[day]).join(', ')}{' '}
                  · {window.start}–{window.end} UTC ·{' '}
                  {window.multiplier !== undefined
                    ? `${window.multiplier}× rates`
                    : window.pricing &&
                      fields
                        .map(([field, label]) =>
                          window.pricing?.[field] != null
                            ? `${label} $${window.pricing[field]}`
                            : null
                        )
                        .filter(Boolean)
                        .join(', ')}
                  {window.exclude_holidays === 'CN' && ' · Except Chinese public holidays'}
                </span>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={`Remove time adjustment ${i + 1} from tier ${index + 1}`}
                  onClick={() =>
                    update(index, { windows: tier.windows?.filter((_, j) => j !== i) })
                  }
                >
                  <Trash2 />
                </Button>
              </div>
            ))}
          </fieldset>
        );
      })}
      {tiers.length > 0 && (
        <FieldHint>
          Blank cache rates use the input rate. Blank reasoning uses the output rate.
        </FieldHint>
      )}
      {error && (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {error.path.at(-1) === 'start_context_length'
            ? 'Enter a whole token count above the previous tier.'
            : 'Enter nonnegative input and output rates. Optional rates must be nonnegative or blank.'}
        </p>
      )}
    </section>
  );
}
