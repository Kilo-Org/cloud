'use client';

import * as React from 'react';
import { Circle } from 'lucide-react';
import { cn } from '@/lib/utils';

type RadioGroupProps = React.ComponentProps<'div'> & {
  value?: string;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
};

const RadioGroupContext = React.createContext<{
  value?: string;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
}>({});

export function RadioGroup({
  value,
  onValueChange,
  disabled,
  className,
  children,
  ...props
}: RadioGroupProps) {
  return (
    <RadioGroupContext.Provider value={{ value, onValueChange, disabled }}>
      <div className={cn('grid gap-2', className)} {...props}>
        {children}
      </div>
    </RadioGroupContext.Provider>
  );
}

type RadioGroupItemProps = {
  value: string;
  id?: string;
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
  'aria-describedby'?: string;
};

export function RadioGroupItem({
  value,
  id,
  className,
  disabled,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
}: RadioGroupItemProps) {
  const {
    value: selectedValue,
    onValueChange,
    disabled: groupDisabled,
  } = React.useContext(RadioGroupContext);
  const isSelected = selectedValue === value;
  const isDisabled = disabled || groupDisabled;

  return (
    <button
      type="button"
      role="radio"
      aria-checked={isSelected}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      id={id}
      disabled={isDisabled}
      onClick={() => !isDisabled && onValueChange?.(value)}
      className={cn(
        'ring-offset-background focus-visible:ring-ring relative flex aspect-square h-4 w-4 items-center justify-center rounded-full border transition-colors motion-reduce:transition-none focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
        isSelected ? 'border-primary text-primary' : 'border-border-strong',
        className
      )}
    >
      {isSelected && <Circle className="h-2.5 w-2.5 fill-current text-current" />}
    </button>
  );
}
