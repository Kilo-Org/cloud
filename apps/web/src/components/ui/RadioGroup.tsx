import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function RadioButtonGroup({
  options,
  value,
  onChange,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const generatedGroupId = useId();
  const [associatedLabelId, setAssociatedLabelId] = useState<string>();

  // Callers often render a visible <label> directly above the group without a
  // `for` attribute. Associate it with the radiogroup so it is announced with a
  // meaningful name instead of being exposed as an unnamed group.
  useEffect(() => {
    if (ariaLabel || ariaLabelledBy) {
      setAssociatedLabelId(undefined);
      return;
    }

    const label = groupRef.current?.previousElementSibling;
    if (
      !label ||
      label.tagName !== 'LABEL' ||
      label.hasAttribute('for') ||
      label.querySelector('input, select, textarea, button') ||
      !label.textContent?.trim()
    ) {
      setAssociatedLabelId(undefined);
      return;
    }

    if (!label.id) {
      label.id = `${generatedGroupId}-label`;
    }
    setAssociatedLabelId(label.id);
  }, [ariaLabel, ariaLabelledBy, generatedGroupId]);

  const labelledBy = ariaLabelledBy ?? associatedLabelId;
  const selectedIndex = options.findIndex(option => option.value === value);
  const focusableIndex = selectedIndex >= 0 ? selectedIndex : 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (options.length === 0) return;

    let delta = 0;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      delta = 1;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      delta = -1;
    } else {
      return;
    }

    event.preventDefault();
    const nextIndex = (index + delta + options.length) % options.length;
    const nextOption = options[nextIndex];
    if (!nextOption) return;
    onChange(nextOption.value);
    optionRefs.current[nextIndex]?.focus();
  };

  return (
    <div
      ref={groupRef}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={labelledBy}
      className="flex gap-1"
    >
      {options.map((option, index) => {
        const isSelected = value === option.value;
        return (
          <Button
            key={option.value}
            ref={el => {
              optionRefs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={isSelected}
            tabIndex={index === focusableIndex ? 0 : -1}
            variant={isSelected ? 'default' : 'outline'}
            size="sm"
            onClick={() => onChange(option.value)}
            onKeyDown={event => handleKeyDown(event, index)}
            className={cn(
              'h-7 flex-1 px-3 py-1 text-xs',
              isSelected
                ? 'bg-primary text-primary-foreground hover:bg-primary/90 shadow'
                : 'hover:bg-accent hover:text-accent-foreground'
            )}
          >
            {option.label}
          </Button>
        );
      })}
    </div>
  );
}
