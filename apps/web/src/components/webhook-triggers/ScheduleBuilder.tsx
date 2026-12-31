'use client';

import { memo, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { CronPreview } from './CronPreview';
import { CronExpressionInput } from './CronExpressionInput';
import { cn } from '@/lib/utils';
import { Code } from 'lucide-react';
import {
  DEFAULT_SCHEDULE,
  DAY_NAMES,
  cronToSchedule,
  formatTime12h,
  type Frequency,
  type SimpleSchedule,
} from './describe-cron';

type ScheduleBuilderProps = {
  cronExpression: string;
  onCronExpressionChange: (value: string) => void;
  timezone: string;
  disabled?: boolean;
};

const DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

const FREQUENCY_OPTIONS: { value: Frequency; label: string }[] = [
  { value: 'every-n-minutes', label: 'Every N minutes' },
  { value: 'hourly', label: 'Every hour' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekdays', label: 'Weekdays (Mon-Fri)' },
  { value: 'weekly', label: 'Weekly on specific days' },
  { value: 'monthly', label: 'Monthly' },
];

// ============================================================================
// Cron <-> Simple conversion
// ============================================================================

function scheduleToCron(s: SimpleSchedule): string {
  switch (s.frequency) {
    case 'every-n-minutes':
      return `*/${s.intervalMinutes} * * * *`;
    case 'hourly':
      return `${s.minute} * * * *`;
    case 'daily':
      return `${s.minute} ${s.hour} * * *`;
    case 'weekdays':
      return `${s.minute} ${s.hour} * * 1-5`;
    case 'weekly': {
      const dayNums = s.days.map((on, i) => (on ? i : -1)).filter(i => i >= 0);
      if (dayNums.length === 0) return `${s.minute} ${s.hour} * * *`; // fallback to daily
      return `${s.minute} ${s.hour} * * ${dayNums.join(',')}`;
    }
    case 'monthly':
      return `${s.minute} ${s.hour} ${s.monthDay} * *`;
  }
}

// ============================================================================
// Main Component
// ============================================================================

export const ScheduleBuilder = memo(function ScheduleBuilder({
  cronExpression,
  onCronExpressionChange,
  timezone,
  disabled,
}: ScheduleBuilderProps) {
  const idPrefix = useId();
  const frequencyTriggerId = `${idPrefix}-frequency-trigger`;
  const intervalInputId = `${idPrefix}-interval-input`;
  const hourTriggerId = `${idPrefix}-hour-trigger`;
  const minuteTriggerId = `${idPrefix}-minute-trigger`;
  const monthDayTriggerId = `${idPrefix}-month-day-trigger`;

  // Determine if the current cron can be shown in simple mode
  const parsedSchedule = useMemo(() => cronToSchedule(cronExpression), [cronExpression]);
  const canShowSimple = parsedSchedule !== null || !cronExpression.trim();
  const schedule = parsedSchedule ?? DEFAULT_SCHEDULE;

  const [isAdvanced, setIsAdvanced] = useState(!canShowSimple);
  const showAdvanced = isAdvanced || !canShowSimple;

  // Sync simple schedule -> cron expression
  const updateSchedule = useCallback(
    (updates: Partial<SimpleSchedule>) => {
      const newSchedule = { ...schedule, ...updates };
      onCronExpressionChange(scheduleToCron(newSchedule));
    },
    [schedule, onCronExpressionChange]
  );

  // When switching from advanced to simple, try to parse the current cron
  const switchToSimple = useCallback(() => {
    if (parsedSchedule) {
      setIsAdvanced(false);
    }
  }, [parsedSchedule]);

  // When switching to advanced, keep the current cron expression
  const switchToAdvanced = useCallback(() => {
    setIsAdvanced(true);
  }, []);

  // When editing in simple mode, seed the cron on mount if empty
  useEffect(() => {
    if (!isAdvanced && !cronExpression.trim()) {
      onCronExpressionChange(scheduleToCron(schedule));
    }
    // Intentional: only seed cron on initial mount, not on every render.
    // Closes over onCronExpressionChange and schedule which are stable at mount time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (showAdvanced) {
    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <Label className="text-xs">Cron Expression</Label>
          {canShowSimple && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={switchToSimple}
              className="text-muted-foreground h-auto p-0 text-xs hover:underline"
            >
              Simple mode
            </Button>
          )}
        </div>
        <CronExpressionInput
          value={cronExpression}
          onChange={onCronExpressionChange}
          disabled={disabled}
          required
        />
        {cronExpression.trim() && <CronPreview expression={cronExpression} timezone={timezone} />}
      </div>
    );
  }

  const showTimeFields = schedule.frequency !== 'every-n-minutes';

  return (
    <div className="space-y-4">
      {/* Frequency */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor={frequencyTriggerId} className="text-xs">
            Repeat
          </Label>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={switchToAdvanced}
            className="text-muted-foreground h-auto gap-1 p-0 text-xs hover:underline"
          >
            <Code className="h-3 w-3" />
            Advanced
          </Button>
        </div>
        <Select
          value={schedule.frequency}
          onValueChange={(v: Frequency) => updateSchedule({ frequency: v })}
          disabled={disabled}
        >
          <SelectTrigger id={frequencyTriggerId} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {FREQUENCY_OPTIONS.map(opt => (
              <SelectItem key={opt.value} value={opt.value}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Interval for every-n-minutes */}
      {schedule.frequency === 'every-n-minutes' && (
        <div className="space-y-2">
          <Label htmlFor={intervalInputId} className="text-xs">
            Every
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id={intervalInputId}
              type="number"
              min={1}
              max={59}
              value={schedule.intervalMinutes}
              onChange={e =>
                updateSchedule({
                  intervalMinutes: Math.max(1, Math.min(59, parseInt(e.target.value, 10) || 1)),
                })
              }
              className="w-20"
              disabled={disabled}
            />
            <span className="text-muted-foreground text-sm">minutes</span>
          </div>
        </div>
      )}

      {/* Time picker */}
      {showTimeFields && (
        <div className="space-y-2">
          <Label htmlFor={hourTriggerId} className="text-xs">
            At
          </Label>
          <div className="flex items-center gap-2">
            <Select
              value={String(schedule.hour)}
              onValueChange={v => updateSchedule({ hour: parseInt(v, 10) })}
              disabled={disabled}
            >
              <SelectTrigger id={hourTriggerId} aria-label="Hour" className="w-[100px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-[200px]">
                {Array.from({ length: 24 }, (_, i) => (
                  <SelectItem key={i} value={String(i)}>
                    {formatTime12h(i, 0).split(':')[0]} {i >= 12 ? 'PM' : 'AM'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="text-muted-foreground">:</span>
            <Select
              value={String(schedule.minute)}
              onValueChange={v => updateSchedule({ minute: parseInt(v, 10) })}
              disabled={disabled}
            >
              <SelectTrigger id={minuteTriggerId} aria-label="Minute" className="w-[80px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-[200px]">
                {[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map(m => (
                  <SelectItem key={m} value={String(m)}>
                    {String(m).padStart(2, '0')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      )}

      {/* Day of week toggles */}
      {schedule.frequency === 'weekly' && (
        <div className="space-y-2">
          <Label className="text-xs">Repeat on</Label>
          <div className="flex gap-1">
            {DAY_LABELS.map((label, i) => (
              <button
                key={i}
                type="button"
                disabled={disabled}
                onClick={() => {
                  const newDays = [...schedule.days];
                  // Prevent deselecting the last day — at least one must remain
                  if (newDays[i] && newDays.filter(Boolean).length <= 1) return;
                  newDays[i] = !newDays[i];
                  updateSchedule({ days: newDays });
                }}
                title={DAY_NAMES[i]}
                aria-label={DAY_NAMES[i]}
                aria-pressed={schedule.days[i]}
                className={cn(
                  'flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-colors',
                  schedule.days[i]
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground hover:bg-muted/80'
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Day of month */}
      {schedule.frequency === 'monthly' && (
        <div className="space-y-2">
          <Label htmlFor={monthDayTriggerId} className="text-xs">
            Day of month
          </Label>
          <Select
            value={String(schedule.monthDay)}
            onValueChange={v => updateSchedule({ monthDay: parseInt(v, 10) })}
            disabled={disabled}
          >
            <SelectTrigger id={monthDayTriggerId} className="w-[80px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-[200px]">
              {Array.from({ length: 31 }, (_, i) => (
                <SelectItem key={i + 1} value={String(i + 1)}>
                  {i + 1}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Summary + Preview */}
      {cronExpression.trim() && (
        <div className="space-y-2">
          <p className="text-muted-foreground text-xs">
            Cron: <code className="bg-muted rounded px-1">{cronExpression}</code>
          </p>
          <CronPreview expression={cronExpression} timezone={timezone} />
        </div>
      )}
    </div>
  );
});
