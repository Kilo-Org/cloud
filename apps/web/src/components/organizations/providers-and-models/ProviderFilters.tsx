import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ProviderCountry } from './ProviderCountry';
import { ZDR_DESCRIPTION } from './PolicyPills';
import type { ProviderPolicyFilter } from './useProvidersAndModelsAllowListsState';

// Filter values refer to training and retention, the inverse of the displayed protections.
const policyFilterOptions = [
  { value: 'all', label: 'All' },
  { value: 'no', label: 'Reported' },
  { value: 'yes', label: 'Not guaranteed' },
] satisfies Array<{ value: ProviderPolicyFilter; label: string }>;

// The group policy drawer sits above the default layer of menus.
const MENU_LAYER = 'z-[90]';

function PolicyFilterSelect({
  label,
  title,
  value,
  onChange,
}: {
  label: string;
  title?: string;
  value: ProviderPolicyFilter;
  onChange: (value: ProviderPolicyFilter) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        const option = policyFilterOptions.find(item => item.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={`${label}: ${policyFilterOptions.find(option => option.value === value)?.label}`}
        title={title}
        className="gap-1.5"
      >
        <span className="text-muted-foreground">{label}:</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={MENU_LAYER}>
        {policyFilterOptions.map(option => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ProviderFilters({
  trains,
  retainsPrompts,
  locations,
  locationOptions,
  onTrainsChange,
  onRetainsPromptsChange,
  onLocationsChange,
}: {
  trains: ProviderPolicyFilter;
  retainsPrompts: ProviderPolicyFilter;
  locations: string[];
  locationOptions: string[];
  onTrainsChange: (value: ProviderPolicyFilter) => void;
  onRetainsPromptsChange: (value: ProviderPolicyFilter) => void;
  onLocationsChange: (value: string[]) => void;
}) {
  const hasFilters = trains !== 'all' || retainsPrompts !== 'all' || locations.length > 0;
  return (
    <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2">
      <PolicyFilterSelect label="No training" value={trains} onChange={onTrainsChange} />
      <PolicyFilterSelect
        label="ZDR"
        title={ZDR_DESCRIPTION}
        value={retainsPrompts}
        onChange={onRetainsPromptsChange}
      />
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="border-input bg-input/30 hover:bg-input/50 gap-1.5 text-sm font-normal"
          >
            <span className="text-muted-foreground">Location:</span>
            {locations.length === 0 ? (
              'All'
            ) : locations.length === 1 ? (
              <ProviderCountry code={locations[0]} />
            ) : (
              `${locations.length} selected`
            )}
            <ChevronDown aria-hidden="true" className="size-4 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-label="Provider location"
          className={`${MENU_LAYER} max-h-72 w-60 overflow-y-auto p-1`}
        >
          {locationOptions.map(code => (
            <label
              key={code}
              className="hover:bg-accent flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
            >
              <Checkbox
                checked={locations.includes(code)}
                onCheckedChange={() =>
                  onLocationsChange(
                    locations.includes(code)
                      ? locations.filter(item => item !== code)
                      : [...locations, code]
                  )
                }
              />
              <span>
                <ProviderCountry code={code} />
              </span>
            </label>
          ))}
        </PopoverContent>
      </Popover>
      {hasFilters && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            onTrainsChange('all');
            onRetainsPromptsChange('all');
            onLocationsChange([]);
          }}
        >
          Clear filters
        </Button>
      )}
    </div>
  );
}
