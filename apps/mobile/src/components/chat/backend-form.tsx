import {
  type ApiKind,
  completionTokenFields,
  defaultCompletionTokenField,
} from '@kilocode/harness-sdk';
import { FlashList } from '@shopify/flash-list';
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import {
  type BackendModel,
  type ChatBackendDraft,
  type StoredChatBackend,
} from '@/lib/chat/backend-store';

import { useBackendCredentials } from './backend-form-credentials';
import { useBackendFormDirty } from './backend-form-dirty';
import { API_KINDS, type BackendFormFields, modelFields } from './backend-form-state';
import { BackendHeadersField } from './backend-headers-field';
import { BackendModelList } from './backend-model-list';
import { useBackendFormActions } from './use-backend-form-actions';

const DISCOVERED_ROW_HEIGHT = 60;
const DISCOVERED_LIST_MAX_HEIGHT = 240;

function discoveredModelKey(model: BackendModel | undefined, index: number): string {
  return model?.id ?? String(index);
}

function DiscoveredRowSeparator() {
  return <View className="h-4" />;
}

export function BackendForm({
  backend,
  onSave,
  onDirtyChange,
}: Readonly<{
  backend?: StoredChatBackend;
  onSave: (draft: ChatBackendDraft) => void;
  /** Unsaved edits, so the sheet can ask before Back or Close drops them. */
  onDirtyChange?: (dirty: boolean) => void;
}>) {
  const { t } = useTranslation();
  const [discovered, setDiscoveredState] = useState<BackendModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatusState] = useState<string | null>(null);
  // Lazily build the draft once: rebuilding it in a useRef initializer would
  // clone the model list (and mint row keys) on every render.
  const fieldsRef = useRef<BackendFormFields | null>(null);
  fieldsRef.current ??= {
    name: backend?.name ?? '',
    baseUrl: backend?.baseUrl ?? '',
    apiKey: backend?.apiKey ?? '',
    headers: JSON.stringify(backend?.headers ?? {}, null, 2),
    apiKind: backend?.apiKind ?? 'chat_completions',
    completionTokenField: backend?.completionTokenField ?? defaultCompletionTokenField,
    models: backend?.models.map(modelFields) ?? [],
  };
  const fields = fieldsRef as { current: BackendFormFields };
  const credentials = useBackendCredentials(fields, backend);
  // The draft lives in `fields`; this only schedules a render after edits that
  // change rendered controls, so the display never drifts from the draft.
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const approvedUrl = useRef(backend?.allowLocalHttp ? backend.baseUrl : null);
  const reportDirty = useBackendFormDirty(fields, onDirtyChange);

  const statusRef = useRef<string | null>(null);
  const setStatus = useCallback((next: string | null) => {
    if (statusRef.current === next) {
      return;
    }
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const discoveredRef = useRef<BackendModel[]>([]);
  const setDiscovered = useCallback<Dispatch<SetStateAction<BackendModel[]>>>(next => {
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Dispatch accepts either a value or an updater; the ref mirrors the resolved state for guarded clears.
    const resolved = typeof next === 'function' ? next(discoveredRef.current) : next;
    if (resolved === discoveredRef.current) {
      return;
    }
    discoveredRef.current = resolved;
    setDiscoveredState(resolved);
  }, []);
  const clearDiscovered = useCallback(() => {
    if (discoveredRef.current.length === 0) {
      return;
    }
    discoveredRef.current = [];
    setDiscoveredState([]);
  }, []);

  const { run } = useBackendFormActions({
    fields,
    approvedUrl,
    bindCredentials: credentials.handleBind,
    onSave,
    setBusy,
    setStatus,
    setDiscovered,
  });

  const addModel = useCallback(
    (model?: BackendModel) => {
      if (model && fields.current.models.some(current => current.id.trim() === model.id)) {
        return;
      }
      const next = modelFields(model);
      fields.current.models = [...fields.current.models, next];
      rerender();
      setStatus(null);
      reportDirty();
    },
    [fields, rerender, setStatus, reportDirty]
  );

  const updateModel = useCallback(
    (key: string, patch: Partial<BackendFormFields['models'][number]>) => {
      const model = fields.current.models.find(item => item.key === key);
      if (!model) {
        return;
      }
      // Mutate the row in place: the row's text inputs are uncontrolled and its
      // switches keep local state, so no parent commit is needed.
      Object.assign(model, patch);
      setStatus(null);
      reportDirty();
    },
    [fields, setStatus, reportDirty]
  );

  const removeModel = useCallback(
    (key: string) => {
      fields.current.models = fields.current.models.filter(item => item.key !== key);
      rerender();
      setStatus(null);
      reportDirty();
    },
    [fields, rerender, setStatus, reportDirty]
  );

  const renderDiscovered = useCallback(
    ({ item }: { item: BackendModel | undefined }) => {
      if (!item) {
        return null;
      }
      return (
        <Button
          variant="outline"
          disabled={busy}
          onPress={() => {
            addModel(item);
          }}
        >
          <Text>{t('modelChat.backends.addDiscovered', { model: item.name })}</Text>
        </Button>
      );
    },
    [addModel, busy, t]
  );

  const { apiKind, completionTokenField, models } = fields.current;
  const discoveredListHeight = Math.min(
    discovered.length * DISCOVERED_ROW_HEIGHT,
    DISCOVERED_LIST_MAX_HEIGHT
  );
  const discoveredListStyle = { flex: 0, height: discoveredListHeight };

  return (
    <View className="gap-4">
      <FormField
        label={t('modelChat.backends.name')}
        defaultValue={fields.current.name}
        disabled={busy}
        onChangeText={name => {
          fields.current.name = name;
          reportDirty();
        }}
      />
      <FormField
        label={t('modelChat.backends.baseUrl')}
        defaultValue={fields.current.baseUrl}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        disabled={busy}
        onChangeText={baseUrl => {
          fields.current.baseUrl = baseUrl;
          credentials.retarget(baseUrl);
          approvedUrl.current = null;
          setStatus(null);
          clearDiscovered();
          reportDirty();
        }}
        onBlur={credentials.handleBind}
      />
      <Text className="text-sm text-muted-foreground">{t('modelChat.backends.baseUrlHelp')}</Text>
      <Text>{t('modelChat.backends.protocol')}</Text>
      <View className="gap-2">
        {(Object.entries(API_KINDS) as [ApiKind, string][]).map(([kind, label]) => (
          <ChoiceRow
            key={kind}
            label={t(label)}
            selected={apiKind === kind}
            disabled={busy}
            onPress={() => {
              fields.current.apiKind = kind;
              rerender();
              setStatus(null);
              clearDiscovered();
              reportDirty();
            }}
          />
        ))}
      </View>
      {apiKind === 'chat_completions' && (
        <View className="gap-2">
          <Text>{t('modelChat.backends.completionTokenFieldHelp')}</Text>
          {completionTokenFields.map(field => (
            <ChoiceRow
              key={field}
              label={field}
              selected={completionTokenField === field}
              disabled={busy}
              onPress={() => {
                fields.current.completionTokenField = field;
                rerender();
                setStatus(null);
                reportDirty();
              }}
            />
          ))}
        </View>
      )}
      <FormField
        key={`apiKey-${credentials.keys.apiKey}`}
        label={t('modelChat.backends.apiKey')}
        defaultValue={fields.current.apiKey}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        disabled={busy}
        onChangeText={apiKey => {
          credentials.setApiKey(apiKey);
          setStatus(null);
          clearDiscovered();
          reportDirty();
        }}
      />
      <BackendHeadersField
        key={`headers-${credentials.keys.headers}`}
        defaultValue={fields.current.headers}
        busy={busy}
        onChangeText={headers => {
          credentials.setHeaders(headers);
          setStatus(null);
          clearDiscovered();
          reportDirty();
        }}
      />
      <Text className="text-sm text-muted-foreground">{t('modelChat.backends.headersHelp')}</Text>
      <Button
        variant="outline"
        loading={busy}
        disabled={busy}
        onPress={() => {
          void run('discover');
        }}
      >
        <Text>{t('modelChat.backends.discover')}</Text>
      </Button>
      <Text className="text-sm text-muted-foreground">{t('modelChat.backends.discoveryHelp')}</Text>
      {discovered.length > 0 && (
        <FlashList<BackendModel>
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={discoveredListStyle}
          data={discovered}
          keyExtractor={discoveredModelKey}
          renderItem={renderDiscovered}
          ItemSeparatorComponent={DiscoveredRowSeparator}
        />
      )}
      <BackendModelList
        models={models}
        busy={busy}
        onChange={updateModel}
        onRemove={removeModel}
        onCheck={key => {
          void run('check', key);
        }}
        onAdd={() => {
          addModel();
        }}
      />
      {status !== null && <Text accessibilityRole="alert">{t(status)}</Text>}
      <Button
        disabled={busy}
        onPress={() => {
          void run('save');
        }}
      >
        <Text>{t('common.save')}</Text>
      </Button>
    </View>
  );
}
