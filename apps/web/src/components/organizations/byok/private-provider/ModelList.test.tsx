import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ByokPrivateProviderType,
  CustomLlmApiKind,
  ModelPricing,
} from '@kilocode/db/schema-types';
import {
  toPrivateModelRow,
  toPrivateProviderForm,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_ENDPOINT_LABELS,
  countModelOverrides,
  formatTokenCount,
  getModelEndpoint,
  getModelFieldVisibility,
} from '@/lib/byok/private-provider-kind';
import type * as PrivateProviderKind from '@/lib/byok/private-provider-kind';
import { ModelList, type ModelSources } from './ModelList';

Object.assign(globalThis, { React });

jest.mock('@/lib/byok/private-provider-kind', () => {
  const actual = jest.requireActual<typeof PrivateProviderKind>('@/lib/byok/private-provider-kind');
  return {
    ...actual,
    formatTokenCount: jest.fn((value: string) => actual.formatTokenCount(value)),
    getModelFieldVisibility: jest.fn((...args: Parameters<typeof actual.getModelFieldVisibility>) =>
      actual.getModelFieldVisibility(...args)
    ),
    countModelOverrides: jest.fn((...args: Parameters<typeof actual.countModelOverrides>) =>
      actual.countModelOverrides(...args)
    ),
  };
});

const mockFormatTokenCount = jest.mocked(formatTokenCount);
const mockGetModelFieldVisibility = jest.mocked(getModelFieldVisibility);
const mockCountModelOverrides = jest.mocked(countModelOverrides);

const sources: ModelSources = {
  onImport: null,
  importPending: false,
  importBlocker: null,
  onModelsDev: () => {},
  onAdd: () => {},
};

type Props = React.ComponentProps<typeof ModelList>;

function model(id: string, changes: Partial<PrivateModelRow> = {}): PrivateModelRow {
  return {
    ...toPrivateModelRow({
      id,
      internal_id: id,
      context_length: 128_000,
      max_completion_tokens: 8_000,
    }),
    ...changes,
  };
}

function formWith(models: PrivateModelRow[], changes: Partial<PrivateProviderForm> = {}) {
  return {
    ...toPrivateProviderForm(null),
    name: 'Provider',
    base_url: 'https://api.example.com/v1',
    api_kinds: ['chat_completions'] as CustomLlmApiKind[],
    models,
    ...changes,
  } satisfies PrivateProviderForm;
}

function propsOf(
  form: PrivateProviderForm,
  callbacks: Pick<Props, 'onEdit' | 'onRemove'> = {
    onEdit: jest.fn(),
    onRemove: jest.fn(),
  },
  overrides: Partial<Props> = {}
): Props {
  return {
    form,
    keyCatalogMode: false,
    catalogModelIds: null,
    sources,
    ...callbacks,
    ...overrides,
  };
}

type RecordedProps = Record<string, unknown>;
type ComponentFn = (props: RecordedProps) => unknown;
type HookSlot = { kind: 'state' | 'memo' | 'effect'; deps?: readonly unknown[]; value?: unknown };
type Instance = {
  fn: ComponentFn;
  props: RecordedProps;
  hooks: HookSlot[];
  output?: unknown;
};
type HookDispatcher = {
  useState: (initial: unknown) => [unknown, (update: unknown) => void];
  useMemo: (factory: () => unknown, deps?: readonly unknown[]) => unknown;
  useCallback: (callback: unknown, deps?: readonly unknown[]) => unknown;
  useEffect: (effect: () => void, deps?: readonly unknown[]) => void;
};
type ReactInternals = { H: HookDispatcher | null };
type MemoLike = {
  $$typeof: symbol;
  type: unknown;
  compare?: ((previous: RecordedProps, next: RecordedProps) => boolean) | null;
};

const TARGET_COMPONENTS = new Set(['ModelRow', 'ModelRowsList']);

function isMemoType(type: unknown): type is MemoLike {
  return (
    typeof type === 'object' &&
    type !== null &&
    (type as { $$typeof?: unknown }).$$typeof === Symbol.for('react.memo')
  );
}

function shallowEqual(previous: RecordedProps, next: RecordedProps) {
  const previousKeys = Object.keys(previous);
  const nextKeys = Object.keys(next);
  if (previousKeys.length !== nextKeys.length) return false;
  return previousKeys.every(key => Object.is(previous[key], next[key]));
}

function depsEqual(previous: readonly unknown[] | undefined, next: readonly unknown[] | undefined) {
  if (!previous || !next || previous.length !== next.length) return false;
  return previous.every((value, index) => Object.is(value, next[index]));
}

function reactInternals(): ReactInternals {
  const react = React as unknown as Record<string, unknown>;
  const internals =
    react.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE ??
    react.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
  if (typeof internals !== 'object' || internals === null) {
    throw new Error('React hook internals are unavailable');
  }
  return internals as ReactInternals;
}

/**
 * A tiny function-component renderer for the model rows. It exercises real React.memo
 * comparisons, hook memoization, and keys without needing a DOM, and records how many row
 * components and per-row formatting helpers run on each update.
 */
function createHarness() {
  const internals = reactInternals();
  const instances = new Map<string, Instance>();
  const labels = new Map<string, RecordedProps>();
  const counts = { rowRenders: 0, listRenders: 0 };

  function invoke(instance: Instance, props: RecordedProps) {
    let index = 0;
    const hooks = instance.hooks;
    const pendingEffects: Array<() => void> = [];
    const dispatcher: HookDispatcher = {
      useState(initial) {
        const slotIndex = index++;
        let slot = hooks[slotIndex];
        if (!slot || slot.kind !== 'state') {
          const state = typeof initial === 'function' ? (initial as () => unknown)() : initial;
          slot = { kind: 'state', value: state };
          hooks[slotIndex] = slot;
        }
        return [
          slot.value,
          (update: unknown) => {
            slot.value =
              typeof update === 'function'
                ? (update as (current: unknown) => unknown)(slot.value)
                : update;
          },
        ];
      },
      useMemo(factory, deps) {
        const slotIndex = index++;
        let slot = hooks[slotIndex];
        if (!slot || slot.kind !== 'memo' || !depsEqual(slot.deps, deps)) {
          slot = { kind: 'memo', deps, value: factory() };
          hooks[slotIndex] = slot;
        }
        return slot.value;
      },
      useCallback(callback, deps) {
        const slotIndex = index++;
        let slot = hooks[slotIndex];
        if (!slot || slot.kind !== 'memo' || !depsEqual(slot.deps, deps)) {
          slot = { kind: 'memo', deps, value: callback };
          hooks[slotIndex] = slot;
        }
        return slot.value;
      },
      useEffect(effect, deps) {
        const slotIndex = index++;
        const slot = hooks[slotIndex];
        if (!slot || slot.kind !== 'effect' || !depsEqual(slot.deps, deps)) {
          hooks[slotIndex] = { kind: 'effect', deps };
          pendingEffects.push(effect);
        }
      },
    };
    const previous = internals.H;
    internals.H = dispatcher;
    let output: unknown;
    try {
      if (instance.fn.name === 'ModelRow') counts.rowRenders += 1;
      if (instance.fn.name === 'ModelRowsList') counts.listRenders += 1;
      output = instance.fn(props);
    } finally {
      internals.H = previous;
    }
    for (const effect of pendingEffects) effect();
    return output;
  }

  function childPath(parent: string, child: unknown, index: number) {
    if (React.isValidElement(child) && child.key !== null) return `${parent}:${String(child.key)}`;
    return `${parent}[${index}]`;
  }

  function walk(node: unknown, path: string) {
    if (Array.isArray(node)) {
      node.forEach((child, index) => walk(child, childPath(path, child, index)));
      return;
    }
    if (!React.isValidElement(node)) return;
    const type: unknown = node.type;
    const props = node.props as RecordedProps;
    const label = props['aria-label'];
    if (typeof label === 'string') labels.set(label, props);

    if (isMemoType(type)) {
      const fn = type.type;
      if (typeof fn === 'function' && TARGET_COMPONENTS.has(fn.name)) {
        const id = path;
        const previous = instances.get(id);
        const same =
          previous &&
          previous.fn === (fn as ComponentFn) &&
          (type.compare
            ? type.compare(previous.props, props)
            : shallowEqual(previous.props, props));
        if (previous && same) {
          // Memoized output skips rendering; re-walk it so labels reflect what stayed mounted.
          walk(previous.output, `${id}#`);
          return;
        }
        const instance = previous ?? { fn: fn as ComponentFn, props, hooks: [] };
        instance.props = props;
        instances.set(id, instance);
        const output = invoke(instance, props);
        instance.output = output;
        walk(output, `${id}#`);
        return;
      }
      walk(props.children, `${path}/child`);
      return;
    }

    if (typeof type === 'function' && TARGET_COMPONENTS.has(type.name)) {
      const id = path;
      const previous = instances.get(id);
      const instance =
        previous && previous.fn === (type as ComponentFn)
          ? previous
          : { fn: type as ComponentFn, props, hooks: [] };
      instance.props = props;
      instances.set(id, instance);
      const output = invoke(instance, props);
      instance.output = output;
      walk(output, `${id}#`);
      return;
    }

    walk(props.children, `${path}/child`);
  }

  function render(props: Props) {
    labels.clear();
    const root = instances.get('root') ?? { fn: ModelList as ComponentFn, props: {}, hooks: [] };
    root.props = props as unknown as RecordedProps;
    instances.set('root', root);
    const output = invoke(root, props as unknown as RecordedProps);
    root.output = output;
    walk(output, 'root');
  }

  function resetCounts() {
    counts.rowRenders = 0;
    counts.listRenders = 0;
    mockFormatTokenCount.mockClear();
    mockGetModelFieldVisibility.mockClear();
    mockCountModelOverrides.mockClear();
  }

  function findByLabel(label: string) {
    const found = labels.get(label);
    if (!found) throw new Error(`No element with aria-label "${label}"`);
    return found;
  }

  return {
    render,
    resetCounts,
    counts,
    findByLabel,
    hasLabel: (label: string) => labels.has(label),
  };
}

function tenModels() {
  return Array.from({ length: 10 }, (_, index) => {
    const row = model(`model-${index + 1}`, { name: `Model ${index + 1}` });
    return row;
  });
}

describe('ModelList rendering', () => {
  test('renders model content, badges, pricing, warnings and labels', () => {
    const pricing: ModelPricing = [{ start_context_length: 0, input: 2, output: 8 }];
    const row = model('anthropic/custom', {
      internal_id: 'upstream',
      name: 'Custom model',
      context_length: '128000',
      max_completion_tokens: '8000',
      flags: ['vision', 'reasoning'],
      serve_catalog_models: true,
      api_kinds: ['messages'],
    });
    row.pricing = { internalId: 'upstream', tiers: pricing };
    const form = formWith([row]);
    const html = renderToStaticMarkup(
      <ModelList
        {...propsOf(form, undefined, {
          keyCatalogMode: false,
          catalogModelIds: { checked: new Set(['anthropic/custom']), served: new Set() },
        })}
      />
    );

    expect(html).toContain('Custom model');
    expect(html).toContain('anthropic/custom → upstream');
    expect(html).toContain('$2 input · $8 output / 1M tokens');
    expect(html).toContain('Not a Kilo catalog model ID, so it is not served in catalog mode');
    expect(html).toContain(
      'No selected API is available. Edit this model or enable its API on the provider.'
    );
    expect(html).toContain('Images');
    expect(html).toContain('Reasoning');
    expect(html).toContain('2 overrides');
    expect(html).toContain('128K · 8K out');
    expect(html).toContain('aria-label="Edit anthropic/custom"');
    expect(html).toContain('aria-label="Remove anthropic/custom"');
  });

  test('renders incomplete rows and keeps the 1-based index fallback for empty ids', () => {
    const first = model('first-model');
    const second = model('', {
      internal_id: '',
      name: '',
      context_length: '',
      max_completion_tokens: '',
    });
    const html = renderToStaticMarkup(<ModelList {...propsOf(formWith([first, second]))} />);

    expect(html).toContain('Incomplete');
    expect(html).toContain('Untitled model');
    expect(html).toContain('aria-label="Edit model 2"');
    expect(html).toContain('aria-label="Remove model 2"');
  });

  test.each(['standard', 'bedrock', 'vertex'] as const)(
    'renders %s provider rows with the endpoint badge',
    type => {
      const row = model('some-model', {
        internal_id: type === 'bedrock' ? 'anthropic.claude-3' : 'gemini-2.5-pro',
      });
      const form = formWith([row], { type });
      const html = renderToStaticMarkup(<ModelList {...propsOf(form)} />);
      const endpoint = getModelEndpoint(row, type);
      expect(html).toContain('some-model');
      if (endpoint) {
        expect(PRIVATE_PROVIDER_ENDPOINT_LABELS[endpoint]).toBeTruthy();
        expect(html).toContain(PRIVATE_PROVIDER_ENDPOINT_LABELS[endpoint]);
      }
      expect(html).not.toContain('Incomplete');
    }
  );
});

describe('ModelList render work', () => {
  test('unrelated form edits skip the rows list and all model rows', () => {
    const form = formWith(tenModels());
    const harness = createHarness();
    const callbacks = { onEdit: jest.fn(), onRemove: jest.fn() };
    harness.render(propsOf(form, callbacks));
    harness.resetCounts();

    const edited = {
      ...form,
      name: 'Renamed provider',
      base_url: 'https://other.example.com/v1',
      region: 'us-east-1',
      project: 'project',
      location: 'us-central1',
    };
    harness.render(propsOf(edited, callbacks));

    expect(harness.counts).toEqual({ rowRenders: 0, listRenders: 0 });
    expect(mockFormatTokenCount).not.toHaveBeenCalled();
    expect(mockGetModelFieldVisibility).not.toHaveBeenCalled();
    expect(mockCountModelOverrides).not.toHaveBeenCalled();
  });

  test('editing one model re-renders and formats only that row', () => {
    const form = formWith(tenModels());
    const harness = createHarness();
    const callbacks = { onEdit: jest.fn(), onRemove: jest.fn() };
    harness.render(propsOf(form, callbacks));
    harness.resetCounts();

    const models = form.models.map((row, index) =>
      index === 3 ? { ...row, name: 'Edited model' } : row
    );
    harness.render(propsOf({ ...form, models }, callbacks));

    expect(harness.counts).toEqual({ rowRenders: 1, listRenders: 1 });
    expect(mockFormatTokenCount).toHaveBeenCalledTimes(2);
    expect(mockGetModelFieldVisibility).toHaveBeenCalledTimes(1);
    expect(mockCountModelOverrides).toHaveBeenCalledTimes(1);
  });

  test('typing in search filters in one pass without re-rendering visible rows', () => {
    const rows = tenModels();
    const indexOf = jest.fn(() => {
      throw new Error('rows.indexOf must not be called while filtering');
    });
    Object.defineProperty(rows, 'indexOf', { value: indexOf, configurable: true });
    const form = formWith(rows);
    const harness = createHarness();
    const callbacks = { onEdit: jest.fn(), onRemove: jest.fn() };
    harness.render(propsOf(form, callbacks));
    harness.resetCounts();

    const search = harness.findByLabel('Search models');
    (search.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'model-10' },
    });
    harness.render(propsOf(form, callbacks));

    expect(indexOf).not.toHaveBeenCalled();
    expect(harness.counts).toEqual({ rowRenders: 0, listRenders: 1 });
    expect(mockFormatTokenCount).not.toHaveBeenCalled();
    expect(mockGetModelFieldVisibility).not.toHaveBeenCalled();
    expect(mockCountModelOverrides).not.toHaveBeenCalled();
    expect(harness.hasLabel('Edit model-10')).toBe(true);
    expect(harness.hasLabel('Remove model-10')).toBe(true);
    expect(harness.hasLabel('Edit model-1')).toBe(false);
    expect(harness.hasLabel('Remove model-1')).toBe(false);

    (harness.findByLabel('Edit model-10').onClick as () => void)();
    expect(callbacks.onEdit).toHaveBeenCalledWith(rows[9].rowKey);
    (harness.findByLabel('Remove model-10').onClick as () => void)();
    expect(callbacks.onRemove).toHaveBeenCalledWith(rows[9].rowKey);
  });

  test('keeps original indices when search filters out earlier rows', () => {
    const rows = tenModels();
    rows[8] = model('', {
      name: 'Last model',
      context_length: '1000',
      max_completion_tokens: '100',
    });
    const form = formWith(rows);
    const harness = createHarness();
    harness.render(propsOf(form));
    const search = harness.findByLabel('Search models');
    (search.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'last' },
    });
    harness.render(propsOf(form));
    // The empty-id row started at index 8, so its fallback label stays "model 9" when filtered.
    expect(harness.findByLabel('Edit model 9')).toBeDefined();
    expect(harness.findByLabel('Remove model 9')).toBeDefined();
    expect(harness.hasLabel('Edit model 1')).toBe(false);
    expect(harness.hasLabel('Edit model 10')).toBe(false);
  });

  test('provider type and API changes re-render and reformat affected rows', () => {
    const form = formWith(tenModels());
    const harness = createHarness();
    const callbacks = { onEdit: jest.fn(), onRemove: jest.fn() };
    harness.render(propsOf(form, callbacks));
    harness.resetCounts();

    const nextType: ByokPrivateProviderType = 'bedrock';
    harness.render(propsOf({ ...form, type: nextType }, callbacks));
    expect(harness.counts).toEqual({ rowRenders: 10, listRenders: 1 });
    expect(mockGetModelFieldVisibility).toHaveBeenCalledTimes(10);

    harness.resetCounts();
    harness.render(propsOf({ ...form, type: nextType, api_kinds: ['messages'] }, callbacks));
    expect(harness.counts).toEqual({ rowRenders: 10, listRenders: 1 });
    expect(mockCountModelOverrides).toHaveBeenCalledTimes(10);
  });
});

function manyModels(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const row = model(`model-${index + 1}`, { name: `Model ${index + 1}` });
    return row;
  });
}

describe('ModelList pagination', () => {
  test('renders at most one page of rows and keeps original indices and callbacks', () => {
    const rows = manyModels(60);
    rows[30] = model('', {
      name: 'Empty id',
      context_length: '1000',
      max_completion_tokens: '100',
    });
    const form = formWith(rows);
    const harness = createHarness();
    const callbacks = { onEdit: jest.fn(), onRemove: jest.fn() };
    harness.render(propsOf(form, callbacks));

    expect(harness.hasLabel('Edit model-1')).toBe(true);
    expect(harness.hasLabel('Edit model-25')).toBe(true);
    expect(harness.hasLabel('Edit model-26')).toBe(false);
    expect(harness.hasLabel('Edit model-60')).toBe(false);
    expect(harness.hasLabel('Next page')).toBe(true);
    expect(harness.findByLabel('Previous page').disabled).toBe(true);

    harness.resetCounts();
    const next = harness.findByLabel('Next page') as { onClick: () => void };
    next.onClick();
    harness.render(propsOf(form, callbacks));

    expect(harness.counts).toEqual({ rowRenders: 25, listRenders: 1 });
    expect(harness.hasLabel('Edit model-26')).toBe(true);
    expect(harness.hasLabel('Edit model-50')).toBe(true);
    expect(harness.hasLabel('Edit model-25')).toBe(false);
    expect(harness.findByLabel('Edit model 31')).toBeDefined();
    expect(harness.findByLabel('Remove model 31')).toBeDefined();
    expect(harness.findByLabel('Previous page').disabled).toBe(false);

    (harness.findByLabel('Edit model 31').onClick as () => void)();
    expect(callbacks.onEdit).toHaveBeenCalledWith(rows[30].rowKey);
    (harness.findByLabel('Remove model 31').onClick as () => void)();
    expect(callbacks.onRemove).toHaveBeenCalledWith(rows[30].rowKey);

    (harness.findByLabel('Next page').onClick as () => void)();
    harness.render(propsOf(form, callbacks));
    expect(harness.findByLabel('Edit model-51')).toBeDefined();
    expect(harness.findByLabel('Edit model-60')).toBeDefined();
    expect(harness.hasLabel('Edit model-50')).toBe(false);
    expect(harness.findByLabel('Next page').disabled).toBe(true);
  });

  test('changing search resets to the first page', () => {
    const form = formWith(manyModels(60));
    const harness = createHarness();
    harness.render(propsOf(form));
    (harness.findByLabel('Next page').onClick as () => void)();
    harness.render(propsOf(form));
    expect(harness.hasLabel('Edit model-25')).toBe(false);

    const search = harness.findByLabel('Search models');
    (search.onChange as (event: { target: { value: string } }) => void)({
      target: { value: 'model' },
    });
    harness.render(propsOf(form));

    expect(harness.hasLabel('Edit model-1')).toBe(true);
    expect(harness.hasLabel('Edit model-25')).toBe(true);
    expect(harness.hasLabel('Edit model-26')).toBe(false);
    expect(harness.findByLabel('Previous page').disabled).toBe(true);
  });

  test('shrinking the model list clamps the active page without leaving an empty page', () => {
    const form = formWith(manyModels(60));
    const harness = createHarness();
    harness.render(propsOf(form));
    (harness.findByLabel('Next page').onClick as () => void)();
    harness.render(propsOf(form));
    (harness.findByLabel('Next page').onClick as () => void)();
    harness.render(propsOf(form));
    expect(harness.hasLabel('Edit model-51')).toBe(true);

    const smaller = formWith(manyModels(30));
    harness.render(propsOf(smaller));
    expect(harness.findByLabel('Edit model-26')).toBeDefined();
    expect(harness.findByLabel('Edit model-30')).toBeDefined();
    expect(harness.hasLabel('Edit model-1')).toBe(false);
    expect(harness.findByLabel('Next page').disabled).toBe(true);

    const tiny = formWith(manyModels(10));
    harness.render(propsOf(tiny));
    expect(harness.findByLabel('Edit model-1')).toBeDefined();
    expect(harness.findByLabel('Edit model-10')).toBeDefined();
    expect(harness.hasLabel('Next page')).toBe(false);
    expect(harness.hasLabel('Previous page')).toBe(false);

    harness.render(propsOf(form));
    expect(harness.findByLabel('Edit model-1')).toBeDefined();
    expect(harness.findByLabel('Edit model-25')).toBeDefined();
    expect(harness.hasLabel('Edit model-51')).toBe(false);
    expect(harness.findByLabel('Previous page').disabled).toBe(true);
  });

  test('normalizes the search query once per search value change', () => {
    const rows = manyModels(50);
    const form = formWith(rows);
    const harness = createHarness();
    harness.render(propsOf(form));

    const rawQuery = ' MODEL-42 ';
    const trimmedQuery = rawQuery.trim();
    const originalTrim = String.prototype.trim;
    const originalToLowerCase = String.prototype.toLowerCase;
    let trimCalls = 0;
    let lowerCalls = 0;
    const trimSpy = jest.spyOn(String.prototype, 'trim').mockImplementation(function (
      this: string
    ) {
      if (this === rawQuery) trimCalls += 1;
      return originalTrim.call(this);
    });
    const lowerSpy = jest.spyOn(String.prototype, 'toLowerCase').mockImplementation(function (
      this: string
    ) {
      if (this === rawQuery || this === trimmedQuery) lowerCalls += 1;
      return originalToLowerCase.call(this);
    });

    try {
      const search = harness.findByLabel('Search models');
      (search.onChange as (event: { target: { value: string } }) => void)({
        target: { value: rawQuery },
      });
      harness.render(propsOf(form));
      expect(harness.hasLabel('Edit model-42')).toBe(true);
      expect(harness.hasLabel('Edit model-1')).toBe(false);
      expect(trimCalls).toBe(1);
      expect(lowerCalls).toBe(1);

      harness.render(propsOf({ ...form, name: 'Renamed provider' }));
      expect(trimCalls).toBe(1);
      expect(lowerCalls).toBe(1);
    } finally {
      trimSpy.mockRestore();
      lowerSpy.mockRestore();
    }
  });
});
