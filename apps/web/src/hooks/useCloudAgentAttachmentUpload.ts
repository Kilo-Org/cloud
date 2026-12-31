'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import { useTRPC } from '@/lib/trpc/utils';
import {
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
  CLOUD_AGENT_IMAGE_MAX_DIMENSION_PX,
  CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES,
  type CloudAgentAttachmentAllowedType,
  type CloudAgentAttachments,
} from '@/lib/cloud-agent/constants';
import { isSubmittableAttachment } from '@/components/cloud-agent-next/chat-input-attachments';
import {
  preprocessImageFile,
  validateImageFileSize,
  type ImageResizeOptions,
  type UploadUrlResult,
} from './useImageUpload';

export type CloudAgentAttachmentFile = {
  id: string;
  file: File;
  contentType: CloudAgentAttachmentAllowedType;
  kind: 'image' | 'document';
  previewUrl?: string;
  status: 'processing' | 'pending' | 'uploading' | 'complete' | 'error';
  progress: number;
  r2Key?: string;
  error?: string;
};

type UploadUrlInput = {
  messageUuid: string;
  attachmentId: string;
  contentType: CloudAgentAttachmentAllowedType;
  contentLength: number;
};

type OrgUploadUrlInput = UploadUrlInput & { organizationId: string };

type UploadUrlItemInput = {
  attachmentId: string;
  contentType: CloudAgentAttachmentAllowedType;
  contentLength: number;
};

type UploadUrlsInput = {
  messageUuid: string;
  items: UploadUrlItemInput[];
};

type OrgUploadUrlsInput = UploadUrlsInput & { organizationId: string };

export type CloudAgentUploadUrlBatchResultItem =
  | {
      attachmentId: string;
      ok: true;
      signedUrl: string;
      key: string;
      expiresAt?: string;
    }
  | {
      attachmentId: string;
      ok: false;
      error: { code: string; message: string };
    };

type ImagePreprocessor = (
  file: File,
  options: {
    allowedTypes: readonly string[];
    maxOriginalFileSizeBytes: number;
    maxFileSizeBytes: number;
    resizeImages?: ImageResizeOptions;
  }
) => Promise<File>;

export type UseCloudAgentAttachmentUploadOptions = {
  messageUuid: string;
  organizationId?: string;
  getUploadUrl?: {
    personal: (input: UploadUrlInput) => Promise<UploadUrlResult>;
    organization: (input: OrgUploadUrlInput) => Promise<UploadUrlResult>;
  };
  getUploadUrls?: {
    personal: (input: UploadUrlsInput) => Promise<CloudAgentUploadUrlBatchResultItem[]>;
    organization: (input: OrgUploadUrlsInput) => Promise<CloudAgentUploadUrlBatchResultItem[]>;
  };
};

export type UseCloudAgentAttachmentUploadReturn = {
  attachments: CloudAgentAttachmentFile[];
  addFiles: (files: FileList | File[]) => void;
  removeAttachment: (attachmentId: string) => void;
  clearAttachments: () => void;
  /**
   * Swap the visible attachments for another conversation's snapshot. In-flight
   * uploads for the outgoing list are aborted, but their pending-ledger rows are
   * NOT released: the snapshot that owns them must decide that on settlement.
   */
  replaceAttachments: (attachments: CloudAgentAttachmentFile[]) => void;
  hasUploadingAttachments: boolean;
  getAttachmentsData: () => CloudAgentAttachments | undefined;
  finalizeAttachments: () => Promise<CloudAgentAttachments | undefined>;
  isDragging: boolean;
  dragHandlers: {
    onDragEnter: (event: React.DragEvent) => void;
    onDragOver: (event: React.DragEvent) => void;
    onDragLeave: (event: React.DragEvent) => void;
    onDrop: (event: React.DragEvent) => void;
  };
};

const CLOUD_AGENT_IMAGE_ALLOWED_TYPE_SET = new Set<string>(CLOUD_AGENT_IMAGE_ALLOWED_TYPES);

const CLOUD_AGENT_DOCUMENT_EXTENSION_TO_MIME = new Map<string, CloudAgentAttachmentAllowedType>();
const CLOUD_AGENT_TEXT_DOCUMENT_TYPES = new Set<string>();

for (const contentType of CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES) {
  if (CLOUD_AGENT_IMAGE_ALLOWED_TYPE_SET.has(contentType)) continue;
  CLOUD_AGENT_DOCUMENT_EXTENSION_TO_MIME.set(
    CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType].toLowerCase(),
    contentType
  );
  if (contentType.startsWith('text/')) {
    CLOUD_AGENT_TEXT_DOCUMENT_TYPES.add(contentType);
  }
}

const CLOUD_AGENT_MARKDOWN_MIME = 'text/markdown' as const;

/**
 * Browsers may report `text/plain` for Markdown files. Accept that alias while
 * keeping every other document extension matched to its canonical MIME.
 */
const CLOUD_AGENT_DOCUMENT_MIME_ALIASES: Partial<
  Record<CloudAgentAttachmentAllowedType, readonly string[]>
> = {
  [CLOUD_AGENT_MARKDOWN_MIME]: ['text/plain'],
};

function formatCloudAgentAttachmentTypeLabel(contentType: CloudAgentAttachmentAllowedType) {
  const extension = CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType];
  const label = contentType.startsWith('image/') ? contentType.slice('image/'.length) : extension;
  return label === 'webp' ? 'WebP' : label.toUpperCase();
}

const CLOUD_AGENT_SUPPORTED_TYPE_LABELS = CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.map(
  formatCloudAgentAttachmentTypeLabel
);
const CLOUD_AGENT_SUPPORTED_TYPE_LIST = `${CLOUD_AGENT_SUPPORTED_TYPE_LABELS.slice(0, -1).join(', ')}, or ${CLOUD_AGENT_SUPPORTED_TYPE_LABELS.at(-1)}`;

export function formatUnsupportedCloudAgentAttachmentError(
  file: Pick<File, 'name' | 'type'>
): string {
  return `File type not supported: ${file.type || file.name}. Attach ${CLOUD_AGENT_SUPPORTED_TYPE_LIST} files.`;
}

export function classifyCloudAgentAttachmentType(
  file: File
): CloudAgentAttachmentAllowedType | null {
  const lastDot = file.name.lastIndexOf('.');
  const extension = lastDot >= 0 ? file.name.slice(lastDot + 1).toLowerCase() : '';
  const documentMime = CLOUD_AGENT_DOCUMENT_EXTENSION_TO_MIME.get(extension);

  if (documentMime) {
    if (!file.type || file.type === documentMime) return documentMime;
    if (CLOUD_AGENT_DOCUMENT_MIME_ALIASES[documentMime]?.includes(file.type)) return documentMime;
    if (documentMime === CLOUD_AGENT_MARKDOWN_MIME) return null;
  }
  if (CLOUD_AGENT_TEXT_DOCUMENT_TYPES.has(file.type)) {
    return null;
  }

  return (
    CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.find(contentType => contentType === file.type) ?? null
  );
}

export async function preprocessCloudAgentAttachmentFile(
  file: File,
  processImage: ImagePreprocessor = preprocessImageFile
): Promise<Pick<CloudAgentAttachmentFile, 'file' | 'contentType' | 'kind'>> {
  const contentType = classifyCloudAgentAttachmentType(file);
  if (!contentType) {
    throw new Error(formatUnsupportedCloudAgentAttachmentError(file));
  }

  if (contentType.startsWith('image/')) {
    const imageFile = await processImage(file, {
      allowedTypes: CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
      maxOriginalFileSizeBytes: CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES,
      maxFileSizeBytes: CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
      resizeImages: { maxDimensionPx: CLOUD_AGENT_IMAGE_MAX_DIMENSION_PX },
    });
    return { file: imageFile, contentType, kind: 'image' };
  }

  const sizeError = validateImageFileSize(
    file,
    CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
    'Final file'
  );
  if (sizeError) {
    throw new Error(sizeError);
  }

  return { file, contentType, kind: 'document' };
}

export function selectFilesWithinAttachmentLimit(
  files: File[],
  currentCount: number
): {
  acceptedFiles: File[];
  rejectedCount: number;
} {
  const availableSlots = Math.max(0, CLOUD_AGENT_ATTACHMENT_MAX_COUNT - currentCount);
  const acceptedFiles = files.slice(0, availableSlots);
  return { acceptedFiles, rejectedCount: files.length - acceptedFiles.length };
}

export function shouldContinueCloudAgentAttachmentUpload(
  isMounted: boolean,
  isCancelled: boolean
): boolean {
  return isMounted && !isCancelled;
}

export function shouldCancelCloudAgentAttachmentUpload(
  status: CloudAgentAttachmentFile['status']
): boolean {
  return status === 'processing' || status === 'pending' || status === 'uploading';
}

export const UPLOAD_PROGRESS_THROTTLE_MS = 100;

export type UploadProgressEmitState = {
  lastProgress: number;
  lastEmittedAt: number | null;
};

export function calculateUploadProgress(loaded: number, total: number): number | null {
  if (!Number.isFinite(loaded) || !Number.isFinite(total) || total <= 0) return null;
  const raw = (loaded / total) * 100;
  if (!Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

export function shouldEmitUploadProgressUpdate(
  progress: number | null,
  now: number,
  state: UploadProgressEmitState,
  throttleMs = UPLOAD_PROGRESS_THROTTLE_MS
): boolean {
  if (progress === null || !Number.isFinite(progress)) return false;
  const clamped = Math.min(100, Math.max(0, Math.round(progress)));
  if (clamped === state.lastProgress) return false;
  if (clamped === 100) return true;
  if (state.lastEmittedAt === null) return true;
  return now - state.lastEmittedAt >= throttleMs;
}

export function buildCloudAgentAttachments(
  messageUuid: string,
  attachments: CloudAgentAttachmentFile[]
): CloudAgentAttachments | undefined {
  const files = attachments
    .filter(isSubmittableAttachment)
    .map(attachment => attachment.r2Key.split('/').at(-1))
    .filter((filename): filename is string => filename !== undefined);

  return files.length > 0 ? { path: messageUuid, files } : undefined;
}

export function useCloudAgentAttachmentUpload(
  options: UseCloudAgentAttachmentUploadOptions
): UseCloudAgentAttachmentUploadReturn {
  const { messageUuid, organizationId, getUploadUrl, getUploadUrls } = options;
  const [attachments, setAttachments] = useState<CloudAgentAttachmentFile[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const attachmentsRef = useRef(attachments);
  const isMountedRef = useRef(true);
  const cancelledAttachmentIdsRef = useRef(new Set<string>());
  const activeUploadsRef = useRef(new Map<string, XMLHttpRequest>());
  const uploadingIdsRef = useRef(new Set<string>());
  const uploadAttachmentRef = useRef<(attachment: CloudAgentAttachmentFile) => Promise<void>>(
    async () => {}
  );
  const dragCounterRef = useRef(0);
  attachmentsRef.current = attachments;

  const trpc = useTRPC();
  const { mutateAsync: personalMutateAsync } = useMutation(
    trpc.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );
  const { mutateAsync: orgMutateAsync } = useMutation(
    trpc.organizations.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );
  const { mutateAsync: personalReleaseMutateAsync } = useMutation(
    trpc.cloudAgentNext.releasePendingUploads.mutationOptions()
  );
  const { mutateAsync: orgReleaseMutateAsync } = useMutation(
    trpc.organizations.cloudAgentNext.releasePendingUploads.mutationOptions()
  );

  const getPresignedUrl = useCallback(
    async (input: UploadUrlInput): Promise<UploadUrlResult> => {
      if (getUploadUrl) {
        return organizationId
          ? getUploadUrl.organization({ ...input, organizationId })
          : getUploadUrl.personal(input);
      }
      return organizationId
        ? orgMutateAsync({ ...input, organizationId })
        : personalMutateAsync(input);
    },
    [getUploadUrl, organizationId, orgMutateAsync, personalMutateAsync]
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      attachmentsRef.current.forEach(attachment => {
        if (shouldCancelCloudAgentAttachmentUpload(attachment.status)) {
          cancelledAttachmentIdsRef.current.add(attachment.id);
        }
        const xhr = activeUploadsRef.current.get(attachment.id);
        if (xhr) {
          xhr.abort();
          activeUploadsRef.current.delete(attachment.id);
        }
        if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      });
    };
  }, []);

  /**
   * Fire-and-forget release of abandoned files' pending-ledger rows. Never
   * blocks removal: a failed release just leaves the row for the 24-hour
   * reaper.
   */
  const releasePendingUploadKeys = useCallback(
    (objectKeys: string[]) => {
      if (objectKeys.length === 0) return;
      void (
        organizationId
          ? orgReleaseMutateAsync({ objectKeys, organizationId })
          : personalReleaseMutateAsync({ objectKeys })
      ).catch(() => {});
    },
    [organizationId, orgReleaseMutateAsync, personalReleaseMutateAsync]
  );

  const uploadAttachmentWithPresignedUrl = useCallback(
    async (attachment: CloudAgentAttachmentFile, result: { signedUrl: string; key: string }) => {
      const canContinue = () =>
        shouldContinueCloudAgentAttachmentUpload(
          isMountedRef.current,
          cancelledAttachmentIdsRef.current.has(attachment.id)
        );
      const updateAttachment = (updates: Partial<CloudAgentAttachmentFile>) => {
        if (!canContinue()) return;
        setAttachments(current => {
          const index = current.findIndex(item => item.id === attachment.id);
          if (index === -1) return current;
          const next = current.slice();
          next[index] = { ...current[index], ...updates };
          return next;
        });
      };

      try {
        // Store the admitted object key as soon as the presign succeeds, so a
        // later remove/clear still releases the pending-ledger row even when
        // the PUT below fails or is cancelled. finalizeAttachments still
        // requires status === 'complete', so a pre-PUT key never leaks a
        // non-uploaded file into the wire.
        updateAttachment({ r2Key: result.key });

        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          activeUploadsRef.current.set(attachment.id, xhr);
          const progressState: UploadProgressEmitState = { lastProgress: 0, lastEmittedAt: null };
          xhr.upload.onprogress = event => {
            if (!event.lengthComputable) return;
            const progress = calculateUploadProgress(event.loaded, event.total);
            const now = Date.now();
            if (
              progress === null ||
              !shouldEmitUploadProgressUpdate(progress, now, progressState)
            ) {
              return;
            }
            progressState.lastProgress = progress;
            progressState.lastEmittedAt = now;
            updateAttachment({ progress });
          };
          xhr.onload = () => {
            activeUploadsRef.current.delete(attachment.id);
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(new Error(`Upload failed with status ${xhr.status}`));
          };
          xhr.onerror = () => {
            activeUploadsRef.current.delete(attachment.id);
            reject(new Error('Network error during upload'));
          };
          xhr.onabort = () => {
            activeUploadsRef.current.delete(attachment.id);
            reject(new Error('Upload cancelled'));
          };
          xhr.open('PUT', result.signedUrl);
          xhr.setRequestHeader('Content-Type', attachment.contentType);
          xhr.send(attachment.file);
        });

        updateAttachment({ status: 'complete', progress: 100, r2Key: result.key });
      } catch (error) {
        if (!canContinue()) return;
        const errorMessage = error instanceof Error ? error.message : 'Upload failed';
        if (errorMessage !== 'Upload cancelled') {
          toast.error(`Failed to upload file: ${errorMessage}`);
        }
        updateAttachment({ status: 'error', error: errorMessage });
      } finally {
        uploadingIdsRef.current.delete(attachment.id);
        cancelledAttachmentIdsRef.current.delete(attachment.id);
      }
    },
    []
  );

  const uploadAttachment = useCallback(
    async (attachment: CloudAgentAttachmentFile) => {
      if (uploadingIdsRef.current.has(attachment.id)) return;
      uploadingIdsRef.current.add(attachment.id);
      const canContinue = () =>
        shouldContinueCloudAgentAttachmentUpload(
          isMountedRef.current,
          cancelledAttachmentIdsRef.current.has(attachment.id)
        );
      const updateAttachment = (updates: Partial<CloudAgentAttachmentFile>) => {
        if (!canContinue()) return;
        setAttachments(current => {
          const index = current.findIndex(item => item.id === attachment.id);
          if (index === -1) return current;
          const next = current.slice();
          next[index] = { ...current[index], ...updates };
          return next;
        });
      };

      try {
        if (!canContinue()) return;
        updateAttachment({ status: 'uploading', progress: 0 });
        const result = await getPresignedUrl({
          messageUuid,
          attachmentId: attachment.id,
          contentType: attachment.contentType,
          contentLength: attachment.file.size,
        });
        if (!canContinue()) {
          // Remove, clear, unmount or a conversation switch cancelled this file
          // while the presign was in flight, so no row holds the admitted key.
          // Release it now instead of leaving it for the 24-hour reaper.
          releasePendingUploadKeys([result.key]);
          return;
        }

        await uploadAttachmentWithPresignedUrl(attachment, result);
      } catch (error) {
        if (!canContinue()) return;
        const errorMessage = error instanceof Error ? error.message : 'Upload failed';
        if (errorMessage !== 'Upload cancelled') {
          toast.error(`Failed to upload file: ${errorMessage}`);
        }
        updateAttachment({ status: 'error', error: errorMessage });
      } finally {
        uploadingIdsRef.current.delete(attachment.id);
        cancelledAttachmentIdsRef.current.delete(attachment.id);
      }
    },
    [getPresignedUrl, messageUuid, releasePendingUploadKeys, uploadAttachmentWithPresignedUrl]
  );

  const uploadPreparedAttachments = useCallback(
    async (readyAttachments: CloudAgentAttachmentFile[]) => {
      if (!getUploadUrls) {
        readyAttachments.forEach(attachment => {
          void uploadAttachmentRef.current(attachment);
        });
        return;
      }

      const targets = readyAttachments.filter(
        attachment => !uploadingIdsRef.current.has(attachment.id)
      );
      if (targets.length === 0) return;
      targets.forEach(attachment => uploadingIdsRef.current.add(attachment.id));

      const canContinue = (attachmentId: string) =>
        shouldContinueCloudAgentAttachmentUpload(
          isMountedRef.current,
          cancelledAttachmentIdsRef.current.has(attachmentId)
        );
      const updateAttachment = (
        attachmentId: string,
        updates: Partial<CloudAgentAttachmentFile>
      ) => {
        if (!canContinue(attachmentId)) return;
        setAttachments(current => {
          const index = current.findIndex(item => item.id === attachmentId);
          if (index === -1) return current;
          const next = current.slice();
          next[index] = { ...current[index], ...updates };
          return next;
        });
      };

      targets.forEach(attachment => {
        updateAttachment(attachment.id, { status: 'uploading', progress: 0 });
      });

      try {
        const items = targets.map(attachment => ({
          attachmentId: attachment.id,
          contentType: attachment.contentType,
          contentLength: attachment.file.size,
        }));
        const results = organizationId
          ? await getUploadUrls.organization({ messageUuid, items, organizationId })
          : await getUploadUrls.personal({ messageUuid, items });
        const resultsById = new Map(results.map(result => [result.attachmentId, result]));
        const cancelledKeys: string[] = [];

        for (const attachment of targets) {
          const result = resultsById.get(attachment.id);
          if (!canContinue(attachment.id)) {
            if (result?.ok) cancelledKeys.push(result.key);
            uploadingIdsRef.current.delete(attachment.id);
            cancelledAttachmentIdsRef.current.delete(attachment.id);
            continue;
          }
          if (!result || !result.ok) {
            const errorMessage = result ? result.error.message : 'Upload failed';
            toast.error(`Failed to upload file: ${errorMessage}`);
            updateAttachment(attachment.id, { status: 'error', error: errorMessage });
            uploadingIdsRef.current.delete(attachment.id);
            cancelledAttachmentIdsRef.current.delete(attachment.id);
            continue;
          }
          void uploadAttachmentWithPresignedUrl(attachment, result);
        }

        if (cancelledKeys.length > 0) {
          releasePendingUploadKeys(cancelledKeys);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Upload failed';
        for (const attachment of targets) {
          if (canContinue(attachment.id)) {
            toast.error(`Failed to upload file: ${errorMessage}`);
            updateAttachment(attachment.id, { status: 'error', error: errorMessage });
          }
          uploadingIdsRef.current.delete(attachment.id);
          cancelledAttachmentIdsRef.current.delete(attachment.id);
        }
      }
    },
    [
      getUploadUrls,
      messageUuid,
      organizationId,
      releasePendingUploadKeys,
      uploadAttachmentWithPresignedUrl,
    ]
  );

  uploadAttachmentRef.current = uploadAttachment;
  const uploadPreparedAttachmentsRef = useRef(uploadPreparedAttachments);
  uploadPreparedAttachmentsRef.current = uploadPreparedAttachments;

  const addFiles = useCallback((files: FileList | File[]) => {
    const selected = selectFilesWithinAttachmentLimit(
      Array.from(files),
      attachmentsRef.current.length
    );
    if (selected.acceptedFiles.length === 0 && selected.rejectedCount > 0) {
      toast.error(`Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} files allowed`);
      return;
    }
    if (selected.rejectedCount > 0) {
      toast.warning(
        `Only adding ${selected.acceptedFiles.length} of ${Array.from(files).length} files (max ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT})`
      );
    }

    const processing = selected.acceptedFiles.flatMap(file => {
      const contentType = classifyCloudAgentAttachmentType(file);
      if (!contentType) {
        toast.error(formatUnsupportedCloudAgentAttachmentError(file));
        return [];
      }
      const kind = contentType.startsWith('image/') ? ('image' as const) : ('document' as const);
      return [
        {
          id: uuidv4(),
          file,
          contentType,
          kind,
          previewUrl: kind === 'image' ? URL.createObjectURL(file) : undefined,
          status: 'processing' as const,
          progress: 0,
        },
      ];
    });
    if (processing.length === 0) return;
    setAttachments(current => [...current, ...processing]);

    void Promise.all(
      processing.map(pending =>
        preprocessCloudAgentAttachmentFile(pending.file)
          .then((processed): CloudAgentAttachmentFile | null => {
            if (
              !shouldContinueCloudAgentAttachmentUpload(
                isMountedRef.current,
                cancelledAttachmentIdsRef.current.has(pending.id)
              )
            ) {
              cancelledAttachmentIdsRef.current.delete(pending.id);
              return null;
            }
            const previewUrl =
              processed.kind === 'image' ? URL.createObjectURL(processed.file) : undefined;
            if (pending.previewUrl) URL.revokeObjectURL(pending.previewUrl);
            const readyAttachment: CloudAgentAttachmentFile = {
              ...pending,
              ...processed,
              previewUrl,
              status: 'pending',
            };
            setAttachments(current =>
              current.map(item => (item.id === pending.id ? readyAttachment : item))
            );
            return readyAttachment;
          })
          .catch(error => {
            if (
              !shouldContinueCloudAgentAttachmentUpload(
                isMountedRef.current,
                cancelledAttachmentIdsRef.current.has(pending.id)
              )
            ) {
              cancelledAttachmentIdsRef.current.delete(pending.id);
              return null;
            }
            const errorMessage = error instanceof Error ? error.message : 'Could not process file';
            toast.error(errorMessage);
            setAttachments(current =>
              current.map(item =>
                item.id === pending.id ? { ...item, status: 'error', error: errorMessage } : item
              )
            );
            return null;
          })
      )
    ).then(ready => {
      const readyAttachments = ready.filter(
        (attachment): attachment is CloudAgentAttachmentFile => attachment !== null
      );
      if (readyAttachments.length > 0) {
        void uploadPreparedAttachmentsRef.current(readyAttachments);
      }
    });
  }, []);

  const removeAttachment = useCallback(
    (attachmentId: string) => {
      const attachment = attachmentsRef.current.find(item => item.id === attachmentId);
      if (!attachment) return;
      if (shouldCancelCloudAgentAttachmentUpload(attachment.status)) {
        cancelledAttachmentIdsRef.current.add(attachmentId);
      }
      const xhr = activeUploadsRef.current.get(attachmentId);
      if (xhr) {
        xhr.abort();
        activeUploadsRef.current.delete(attachmentId);
      }
      if (attachment.r2Key) {
        releasePendingUploadKeys([attachment.r2Key]);
      }
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
      setAttachments(current => current.filter(item => item.id !== attachmentId));
    },
    [releasePendingUploadKeys]
  );

  const clearAttachments = useCallback(() => {
    releasePendingUploadKeys(
      attachmentsRef.current
        .map(attachment => attachment.r2Key)
        .filter((key): key is string => Boolean(key))
    );
    attachmentsRef.current.forEach(attachment => {
      if (shouldCancelCloudAgentAttachmentUpload(attachment.status)) {
        cancelledAttachmentIdsRef.current.add(attachment.id);
      }
      const xhr = activeUploadsRef.current.get(attachment.id);
      if (xhr) {
        xhr.abort();
        activeUploadsRef.current.delete(attachment.id);
      }
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    });
    setAttachments([]);
  }, [releasePendingUploadKeys]);

  const replaceAttachments = useCallback((next: CloudAgentAttachmentFile[]) => {
    attachmentsRef.current.forEach(attachment => {
      if (shouldCancelCloudAgentAttachmentUpload(attachment.status)) {
        cancelledAttachmentIdsRef.current.add(attachment.id);
      }
      const xhr = activeUploadsRef.current.get(attachment.id);
      if (xhr) {
        xhr.abort();
        activeUploadsRef.current.delete(attachment.id);
      }
    });
    setAttachments(next);
    const pending = next.filter(attachment => attachment.status === 'pending');
    if (pending.length > 0) {
      void uploadPreparedAttachmentsRef.current(pending);
    }
  }, []);

  const getAttachmentsData = useCallback(
    () => buildCloudAgentAttachments(messageUuid, attachmentsRef.current),
    [messageUuid]
  );

  /**
   * Build the attachment payload for the caller to submit. The pending-ledger
   * rows are linked by the server as part of the send or prepare dispatch, so
   * this side must not link them earlier: a row this side linked before a send
   * that never happened would keep its object out of the reaper's reach.
   */
  const finalizeAttachments = useCallback(async (): Promise<CloudAgentAttachments | undefined> => {
    return getAttachmentsData();
  }, [getAttachmentsData]);

  const handleDragEnter = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current += 1;
    if (event.dataTransfer.types.includes('Files')) setIsDragging(true);
  }, []);
  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);
  const handleDragLeave = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current -= 1;
    if (dragCounterRef.current === 0) setIsDragging(false);
  }, []);
  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragging(false);
      if (event.dataTransfer.files.length > 0) addFiles(event.dataTransfer.files);
    },
    [addFiles]
  );

  return {
    attachments,
    addFiles,
    removeAttachment,
    clearAttachments,
    replaceAttachments,
    hasUploadingAttachments: attachments.some(attachment =>
      shouldCancelCloudAgentAttachmentUpload(attachment.status)
    ),
    getAttachmentsData,
    finalizeAttachments,
    isDragging,
    dragHandlers: {
      onDragEnter: handleDragEnter,
      onDragOver: handleDragOver,
      onDragLeave: handleDragLeave,
      onDrop: handleDrop,
    },
  };
}
