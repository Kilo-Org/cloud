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
import type { PolicyFilters, ProviderPolicyFilter, RequirementFilter } from './policyFilters';
import { NO_POLICY_FILTERS } from './policyFilters';

// Filter values refer to training and retention, the inverse of the displayed protections.
const policyFilterOptions = [
  { value: 'all', label: 'All' },
  { value: 'no', label: 'Reported' },
  { value: 'yes', label: 'Not guaranteed' },
] satisfies Array<{ value: ProviderPolicyFilter; label: string }>;

const requirementFilterOptions = [
  { value: 'all', label: 'All' },
  { value: 'openrouter', label: 'OpenRouter' },
  { value: 'byok', label: 'BYOK' },
  { value: 'either', label: 'OpenRouter or BYOK' },
  { value: 'none', label: 'None' },
] satisfies Array<{ value: RequirementFilter; label: string }>;

// The group policy drawer sits above the default layer of menus.
const MENU_LAYER = 'z-[90]';

function FilterSelect<Value extends string>({
  label,
  title,
  options,
  value,
  onChange,
}: {
  label: string;
  title?: string;
  options: ReadonlyArray<{ value: Value; label: string }>;
  value: Value;
  onChange: (value: Value) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        const option = options.find(item => item.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={`${label}: ${options.find(option => option.value === value)?.label}`}
        title={title}
        className="gap-1.5"
      >
        <span className="text-muted-foreground">{label}:</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent className={MENU_LAYER}>
        {options.map(option => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ProviderFilters({
  filters,
  onFiltersChange,
  showOpenRouter,
  location,
}: {
  filters: PolicyFilters;
  onFiltersChange: (filters: PolicyFilters) => void;
  /** Offer the OpenRouter requirement, which rows only show in organizations with gateway settings. */
  showOpenRouter: boolean;
  location?: {
    selected: string[];
    options: string[];
    onChange: (value: string[]) => void;
  };
}) {
  const hasFilters =
    filters.trains !== 'all' ||
    filters.retainsPrompts !== 'all' ||
    filters.requirement !== 'all' ||
    (location?.selected.length ?? 0) > 0;
  return (
    <div role="group" aria-label="Filters" className="flex flex-wrap items-center gap-2">
      <FilterSelect
        label="No training"
        options={policyFilterOptions}
        value={filters.trains}
        onChange={trains => onFiltersChange({ ...filters, trains })}
      />
      <FilterSelect
        label="ZDR"
        title={ZDR_DESCRIPTION}
        options={policyFilterOptions}
        value={filters.retainsPrompts}
        onChange={retainsPrompts => onFiltersChange({ ...filters, retainsPrompts })}
      />
      <FilterSelect
        label="Requires"
        options={
          showOpenRouter
            ? requirementFilterOptions
            : requirementFilterOptions.filter(
                option => option.value !== 'openrouter' && option.value !== 'either'
              )
        }
        value={filters.requirement}
        onChange={requirement => onFiltersChange({ ...filters, requirement })}
      />
      {location && <LocationFilter {...location} />}
      {hasFilters && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            onFiltersChange(NO_POLICY_FILTERS);
            location?.onChange([]);
          }}
        >
          Clear filters
        </Button>
      )}
    </div>
  );
}

function LocationFilter({
  selected: locations,
  options: locationOptions,
  onChange: onLocationsChange,
}: {
  selected: string[];
  options: string[];
  onChange: (value: string[]) => void;
}) {
  return (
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
  );
}
