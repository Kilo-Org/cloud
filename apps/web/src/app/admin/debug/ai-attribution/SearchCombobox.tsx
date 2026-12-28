'use client';

import { useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { ChevronsUpDown, Check, Loader2, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

type SearchComboboxProps<T> = {
  value: string;
  displayValue: string;
  onValueChange: (value: string) => void;
  disabled?: boolean;
  searchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchPlaceholder: string;
  loadingText?: string;
  isLoading?: boolean;
  emptyState?: ReactNode;
  items: readonly T[] | undefined;
  getItemValue: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  icon: LucideIcon;
};

export function SearchCombobox<T>({
  value,
  displayValue,
  onValueChange,
  disabled = false,
  searchQuery,
  onSearchQueryChange,
  searchPlaceholder,
  loadingText = 'Loading...',
  isLoading = false,
  emptyState,
  items,
  getItemValue,
  renderItem,
  icon: Icon,
}: SearchComboboxProps<T>) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const handleSelect = (itemValue: string) => {
    onValueChange(itemValue);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className="w-full justify-between font-mono"
          ref={triggerRef}
          disabled={disabled}
        >
          <span className={cn('truncate', !value && 'text-muted-foreground')}>{displayValue}</span>
          <ChevronsUpDown className="ml-2 h-4 w-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="p-0"
        align="start"
        style={{ width: triggerRef.current?.offsetWidth }}
      >
        <Command shouldFilter={false}>
          <CommandInput
            placeholder={searchPlaceholder}
            value={searchQuery}
            onValueChange={onSearchQueryChange}
          />
          <CommandList className="max-h-64 overflow-auto">
            {isLoading && (
              <div className="flex items-center justify-center py-6">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="ml-2 text-sm">{loadingText}</span>
              </div>
            )}
            {!isLoading && emptyState}
            {!isLoading && items && items.length > 0 && (
              <CommandGroup>
                {items.map(item => {
                  const itemValue = getItemValue(item);
                  return (
                    <CommandItem
                      key={itemValue}
                      value={itemValue}
                      onSelect={() => handleSelect(itemValue)}
                      className="flex items-center gap-2"
                    >
                      <Icon className="text-muted-foreground size-3.5" />
                      {renderItem(item)}
                      <Check
                        className={cn(
                          'ml-auto h-4 w-4',
                          itemValue === value ? 'opacity-100' : 'opacity-0'
                        )}
                      />
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
