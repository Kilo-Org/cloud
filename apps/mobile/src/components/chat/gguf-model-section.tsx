/* eslint-disable max-lines -- the controls, scoped row wrapper, direct-link form, and section share one module */
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { PackageSearch } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { localTargetId } from '@/lib/chat/backend-target';
import { GGUF_URL_ERROR_KEYS, readGgufLink } from '@/lib/chat/gguf-catalog';
import {
  ggufDownloadActions,
  type GgufFileState,
  ggufUrlSource,
  useGgufFileState,
  useGgufModelSectionState,
} from '@/lib/chat/gguf-models';
import {
  type GgufDownload,
  type GgufDownloadProblem,
  type GgufDownloadsSnapshot,
} from '@/lib/chat/gguf-records';
import { formatFileSize } from '@/lib/format';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

import { BackendProviderChoice, type ProviderSelection } from './backend-provider-choices';
import { modelCapabilityKey } from './model-capability';

/**
 * The catalog key of each GGUF failure. Exported because the local failure
 * copy fixture renders the same problems through the same row.
 */
export const GGUF_FAILURE_KEYS = {
  space: 'modelChat.gguf.errors.space',
  network: 'modelChat.gguf.errors.network',
  invalidFile: 'modelChat.gguf.errors.invalidFile',
  checksum: 'modelChat.gguf.errors.checksum',
  unreadable: 'modelChat.gguf.errors.unreadable',
  writeFailed: 'modelChat.gguf.errors.writeFailed',
} as const satisfies Record<GgufDownloadProblem, string>;

function progressKey(download: GgufDownload): string {
  if (download.phase === 'verifying') {
    return 'modelChat.gguf.verifying';
  }
  // The phase decides first: a paused link download has no stated length yet,
  // and its row must not read "Downloading" beside a Resume button.
  if (download.phase === 'paused') {
    return 'modelChat.gguf.paused';
  }
  // A retried transfer explains the counter that went back to zero. The paused
  // line above keeps the row's own state when the retried transfer is paused.
  if (download.retrying) {
    return download.total > 0 ? 'modelChat.gguf.retrying' : 'modelChat.gguf.retryingUnknown';
  }
  if (download.total <= 0) {
    return 'modelChat.gguf.downloadingUnknown';
  }
  return 'modelChat.gguf.downloading';
}

type ControlsProps = {
  readonly fileId: string;
  readonly name: string;
  /** Explicit snapshot for callers that already hold one; omitted rows select their own. */
  readonly snapshot?: GgufDownloadsSnapshot;
  readonly onDownload: (() => void) | undefined;
  /**
   * The quant or model name that tells this row from the others on the same
   * screen. Every control on the row appends it to its visible label, so a
   * spoken label still matches what the control shows.
   */
  readonly downloadDetail?: string;
};

/**
 * The visible label of one control, followed by the row detail that tells the
 * rows apart. A blank detail names nothing, so the control keeps its visible
 * text as the name.
 */
function namedWithDetail(text: string, detail: string | undefined): string | undefined {
  return detail ? `${text} (${detail})` : undefined;
}

/** Pause or resume, and cancel, for one row's transfer. */
function TransferControls({
  download,
  detail,
}: Readonly<{ download: GgufDownload; detail: string | undefined }>) {
  const { t } = useTranslation();
  const transferText = t(
    download.phase === 'paused' ? 'modelChat.gguf.resume' : 'modelChat.gguf.pause'
  );
  const cancelText = t('common.cancel');
  return (
    <View className="flex-row gap-2">
      <Button
        variant="outline"
        disabled={download.pending}
        accessibilityLabel={namedWithDetail(transferText, detail)}
        onPress={() => {
          if (download.phase === 'paused') {
            ggufDownloadActions.resume(download.fileId);
          } else {
            ggufDownloadActions.pause(download.fileId);
          }
        }}
      >
        <Text>{transferText}</Text>
      </Button>
      <Button
        variant="ghost"
        accessibilityLabel={namedWithDetail(cancelText, detail)}
        onPress={() => {
          ggufDownloadActions.cancel(download.fileId);
        }}
      >
        <Text>{cancelText}</Text>
      </Button>
    </View>
  );
}

function fileStateOf(snapshot: GgufDownloadsSnapshot, fileId: string): GgufFileState {
  return {
    record: snapshot.models.find(model => model.fileId === fileId),
    download: snapshot.download?.fileId === fileId ? snapshot.download : undefined,
    failure: snapshot.failure?.fileId === fileId ? snapshot.failure : undefined,
    downloading: snapshot.download !== null,
    loadFailed: snapshot.loadFailed,
  };
}

type ControlsViewProps = {
  readonly fileId: string;
  readonly name: string;
  readonly state: GgufFileState;
  readonly onDownload: (() => void) | undefined;
  readonly downloadDetail?: string;
};

function GgufDownloadControlsView({
  fileId,
  name,
  state,
  onDownload,
  downloadDetail,
}: ControlsViewProps) {
  const { t, i18n } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const { record, download, failure } = state;
  const size = (bytes: number) => formatFileSize(bytes, i18n.language);
  const downloadText = t('modelChat.gguf.download');
  const deleteText = t('common.delete');
  // A voice-control user asks for the row by what it shows, so every control's
  // name starts with that visible label and appends the one detail that tells
  // the rows apart. Callers pass data (a quant label, a model name), never a
  // whole sentence, so no wording can drop the visible label.
  const detail = downloadDetail?.trim();
  return (
    <>
      {record !== undefined && (
        <>
          <Text>{t('modelChat.gguf.downloaded', { size: size(record.sizeBytes) })}</Text>
          <Text variant="muted">{t(modelCapabilityKey(record.tools, record.vision))}</Text>
          <Button
            variant="ghost"
            accessibilityLabel={namedWithDetail(deleteText, detail)}
            onPress={() => {
              confirm({
                title: t('modelChat.gguf.deleteTitle'),
                message: t('modelChat.gguf.deleteMessage', { name }),
                confirmLabel: deleteText,
                onConfirm: () => {
                  void ggufDownloadActions.remove(fileId);
                },
              });
            }}
          >
            <Text>{deleteText}</Text>
          </Button>
        </>
      )}
      {download !== undefined && (
        <>
          <Text accessibilityLiveRegion="polite">
            {t(progressKey(download), {
              written: size(download.written),
              total: size(download.total),
            })}
          </Text>
          {download.phase !== 'verifying' && (
            <TransferControls download={download} detail={detail} />
          )}
        </>
      )}
      {record === undefined && download === undefined && onDownload !== undefined && (
        <Button
          variant="outline"
          disabled={state.downloading || state.loadFailed}
          onPress={onDownload}
          accessibilityLabel={namedWithDetail(downloadText, detail)}
        >
          <Text>{downloadText}</Text>
        </Button>
      )}
      {failure !== undefined && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t(GGUF_FAILURE_KEYS[failure.problem])}
        </Text>
      )}
      {dialog}
    </>
  );
}

function ScopedGgufDownloadControls({
  fileId,
  name,
  onDownload,
  downloadDetail,
}: Omit<ControlsProps, 'snapshot'>) {
  const state = useGgufFileState(fileId);
  return (
    <GgufDownloadControlsView
      fileId={fileId}
      name={name}
      state={state}
      onDownload={onDownload}
      downloadDetail={downloadDetail}
    />
  );
}

/** One model's state on the device: downloaded, downloading, or ready to download. */
export function GgufDownloadControls({
  fileId,
  name,
  snapshot,
  onDownload,
  downloadDetail,
}: ControlsProps) {
  if (snapshot === undefined) {
    return (
      <ScopedGgufDownloadControls
        fileId={fileId}
        name={name}
        onDownload={onDownload}
        downloadDetail={downloadDetail}
      />
    );
  }
  return (
    <GgufDownloadControlsView
      fileId={fileId}
      name={name}
      state={fileStateOf(snapshot, fileId)}
      onDownload={onDownload}
      downloadDetail={downloadDetail}
    />
  );
}

function DirectLinkForm({
  downloading,
  loadFailed,
}: Readonly<{ downloading: boolean; loadFailed: boolean }>) {
  const { t } = useTranslation();
  const link = useRef('');
  const [error, setError] = useState<string | null>(null);
  const [field, setField] = useState(0);
  const start = async () => {
    const parsed = readGgufLink(link.current);
    if (!parsed.ok) {
      setError(GGUF_URL_ERROR_KEYS[parsed.problem]);
      return;
    }
    setError(null);
    if (ggufDownloadActions.start(await ggufUrlSource(parsed.value.url, parsed.value.name))) {
      link.current = '';
      setField(previous => previous + 1);
    }
  };
  return (
    <View className="gap-3">
      <FormField
        key={field}
        label={t('modelChat.gguf.url')}
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        onChangeText={text => {
          link.current = text;
          setError(null);
        }}
        {...(error === null ? {} : { error: t(error) })}
      />
      <Text variant="muted">{t('modelChat.gguf.urlHelp')}</Text>
      <Button
        variant="outline"
        disabled={downloading || loadFailed}
        onPress={() => {
          void start();
        }}
      >
        <Text>{t('modelChat.gguf.downloadUrl')}</Text>
      </Button>
    </View>
  );
}

/** Downloaded and downloading GGUF models, the browse entry, and the direct link form. */
export function GgufModelSection({
  onBrowse,
  ...selection
}: Readonly<{ onBrowse: () => void }> & ProviderSelection) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const state = useGgufModelSectionState();
  const [advanced, setAdvanced] = useState(false);
  const active =
    state.downloadFileId === undefined || state.downloadName === undefined
      ? null
      : { fileId: state.downloadFileId, name: state.downloadName };
  const rows = [
    ...state.models.map(model => ({ fileId: model.fileId, name: model.name })),
    ...(active === null || state.models.some(model => model.fileId === active.fileId)
      ? []
      : [active]),
  ];
  const failure =
    state.failureFileId === undefined || state.failureProblem === undefined
      ? null
      : { fileId: state.failureFileId, problem: state.failureProblem };
  const otherFailure =
    failure !== null && !rows.some(row => row.fileId === failure.fileId) ? failure : null;
  const downloading = state.downloadFileId !== undefined;
  return (
    <View className="gap-3">
      <Text variant="heading">{t('modelChat.gguf.title')}</Text>
      <Text variant="muted">{t('modelChat.gguf.help')}</Text>
      <Button onPress={onBrowse}>
        <PackageSearch size={18} color={colors.primaryForeground} />
        <Text>{t('modelChat.catalog.browse')}</Text>
      </Button>
      {state.loadFailed && (
        <Card>
          <Text>{t('common.couldNotLoadModels')}</Text>
          <Button
            variant="outline"
            onPress={() => {
              ggufDownloadActions.retryLoad();
            }}
          >
            <Text>{t('common.tryAgain')}</Text>
          </Button>
        </Card>
      )}
      {rows.map(row => (
        <Card key={row.fileId}>
          <BackendProviderChoice
            {...selection}
            name={row.name}
            description={t('modelChat.gguf.localPurpose')}
            modelId={
              state.models.some(model => model.fileId === row.fileId)
                ? localTargetId('gguf', row.fileId)
                : undefined
            }
          />
          <GgufDownloadControls
            fileId={row.fileId}
            name={row.name}
            downloadDetail={row.name}
            onDownload={undefined}
          />
        </Card>
      ))}
      <Button
        variant="ghost"
        onPress={() => {
          setAdvanced(current => !current);
        }}
        accessibilityState={{ expanded: advanced }}
      >
        <Text>{t('modelChat.gguf.advanced')}</Text>
      </Button>
      {advanced && <DirectLinkForm downloading={downloading} loadFailed={state.loadFailed} />}
      {otherFailure !== null && (
        <Text accessibilityRole="alert" className="text-destructive">
          {t(GGUF_FAILURE_KEYS[otherFailure.problem])}
        </Text>
      )}
    </View>
  );
}
