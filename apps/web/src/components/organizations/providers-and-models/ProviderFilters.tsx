import { ChevronDown } from 'lucide-react';
import { OrganizationDataRegionSchema } from '@kilocode/db/schema-types';
import { ORGANIZATION_DATA_REGION_NAMES } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ProviderCountry } from './ProviderCountry';
import { ZDR_DESCRIPTION } from './PolicyPills';
import type {
  PolicyFilters,
  ProviderPolicyFilter,
  RegionFilter,
  RequirementFilter,
} from './policyFilters';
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

type FilterOption<Value extends string> = { value: Value; label: string };

const regionFilterOptions: FilterOption<RegionFilter>[] = [{ value: 'all', label: 'All' }];

const regionFilterGroups: Array<{ label: string; options: FilterOption<RegionFilter>[] }> = [
  {
    label: 'Available',
    options: OrganizationDataRegionSchema.options.map(region => ({
      value: region,
      label: ORGANIZATION_DATA_REGION_NAMES[region],
    })),
  },
  {
    label: 'Not available',
    options: OrganizationDataRegionSchema.options.map(region => ({
      value: `not-${region}`,
      label: `Not in ${ORGANIZATION_DATA_REGION_NAMES[region]}`,
    })),
  },
];

// The group policy drawer sits above the default layer of menus.
const MENU_LAYER = 'z-[90]';

function FilterSelect<Value extends string>({
  label,
  title,
  options,
  groups = [],
  value,
  onChange,
}: {
  label: string;
  title?: string;
  options: ReadonlyArray<FilterOption<Value>>;
  /** Labelled options listed after `options`. */
  groups?: ReadonlyArray<{ label: string; options: ReadonlyArray<FilterOption<Value>> }>;
  value: Value;
  onChange: (value: Value) => void;
}) {
  const allOptions = [...options, ...groups.flatMap(group => group.options)];
  return (
    <Select
      value={value}
      onValueChange={next => {
        const option = allOptions.find(item => item.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger
        size="sm"
        aria-label={`${label}: ${allOptions.find(option => option.value === value)?.label}`}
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
        {groups.map(group => (
          <SelectGroup key={group.label}>
            <SelectLabel>{group.label}</SelectLabel>
            {group.options.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ProviderFilters({
  filters,
  onFiltersChange,
  showOpenRouter,
  showRegions = false,
  headquarters,
}: {
  filters: PolicyFilters;
  onFiltersChange: (filters: PolicyFilters) => void;
  /** Offer the OpenRouter requirement, which rows only show in organizations with gateway settings. */
  showOpenRouter: boolean;
  showRegions?: boolean;
  headquarters?: {
    selected: string[];
    options: string[];
    onChange: (value: string[]) => void;
  };
}) {
  const hasFilters =
    filters.trains !== 'all' ||
    filters.retainsPrompts !== 'all' ||
    filters.requirement !== 'all' ||
    filters.region !== 'all' ||
    (headquarters?.selected.length ?? 0) > 0;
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
      {showRegions && (
        <FilterSelect
          label="Region"
          options={regionFilterOptions}
          groups={regionFilterGroups}
          value={filters.region}
          onChange={region => onFiltersChange({ ...filters, region })}
        />
      )}
      {headquarters && <HeadquartersFilter {...headquarters} />}
      {hasFilters && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            onFiltersChange(NO_POLICY_FILTERS);
            headquarters?.onChange([]);
          }}
        >
          Clear filters
        </Button>
      )}
    </div>
  );
}

function HeadquartersFilter({
  selected,
  options,
  onChange,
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
          <span className="text-muted-foreground">Headquarters:</span>
          {selected.length === 0 ? (
            'All'
          ) : selected.length === 1 ? (
            <ProviderCountry code={selected[0]} />
          ) : (
            `${selected.length} selected`
          )}
          <ChevronDown aria-hidden="true" className="size-4 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Provider headquarters"
        className={`${MENU_LAYER} max-h-72 w-60 overflow-y-auto p-1`}
      >
        {options.map(code => (
          <label
            key={code}
            className="hover:bg-accent flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm"
          >
            <Checkbox
              checked={selected.includes(code)}
              onCheckedChange={() =>
                onChange(
                  selected.includes(code)
                    ? selected.filter(item => item !== code)
                    : [...selected, code]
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
