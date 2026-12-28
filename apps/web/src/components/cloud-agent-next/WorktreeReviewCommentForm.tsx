'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_WORKTREE_REVIEW_COMMENT_LENGTH, sameWorktreeReviewCapture } from './worktree-review';
import type { WorktreeReviewEditor } from './worktree-review-bindings';

const COMMENT_COMMIT_DEBOUNCE_MS = 250;

export type WorktreeReviewCommentFormControls = {
  flush: () => void;
  cancel: () => void;
};

function clearPendingTimer(timer: { current: ReturnType<typeof setTimeout> | null }) {
  if (timer.current !== null) {
    clearTimeout(timer.current);
    timer.current = null;
  }
}

function sameEditorIdentity(left: WorktreeReviewEditor, right: WorktreeReviewEditor): boolean {
  if (left === right) return true;
  return (
    left.commentId === right.commentId &&
    left.anchor.path === right.anchor.path &&
    left.anchor.range.side === right.anchor.range.side &&
    left.anchor.range.startLine === right.anchor.range.startLine &&
    left.anchor.range.endLine === right.anchor.range.endLine &&
    left.anchor.quote.source === right.anchor.quote.source &&
    left.anchor.quote.lines.length === right.anchor.quote.lines.length &&
    left.anchor.quote.lines.every((line, index) => {
      const other = right.anchor.quote.lines[index];
      return (
        other !== undefined &&
        line.lineNumber === other.lineNumber &&
        line.kind === other.kind &&
        line.text === other.text
      );
    }) &&
    sameWorktreeReviewCapture(left.anchor.capture, right.anchor.capture)
  );
}

export function WorktreeReviewCommentForm({
  editor,
  header,
  error,
  disabled = false,
  disabledReason,
  onChange,
  onSave,
  containerClassName = 'min-w-0 space-y-4',
  formClassName = 'space-y-4',
  textareaClassName,
  controls,
  activeEditor,
}: {
  editor: WorktreeReviewEditor;
  header?: ReactNode;
  error?: string;
  disabled?: boolean;
  disabledReason?: string;
  onChange: (editor: WorktreeReviewEditor | null) => void;
  onSave: () => void;
  containerClassName?: string;
  formClassName?: string;
  textareaClassName?: string;
  controls?: { current: WorktreeReviewCommentFormControls | null };
  activeEditor?: { current: WorktreeReviewEditor | null };
}) {
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const isDisabled = disabled || Boolean(disabledReason);
  const [localText, setLocalText] = useState(editor.text);
  const syncedText = useRef(editor.text);
  const committedText = useRef(editor.text);
  const latestText = useRef(editor.text);
  const identity = useRef(editor);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const disabledRef = useRef(isDisabled);
  disabledRef.current = isDisabled;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipBlurCommit = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const activeEditorRef = useRef(activeEditor);
  activeEditorRef.current = activeEditor;
  const commitRef = useRef<() => void>(() => {});
  const cancelRef = useRef<() => void>(() => {});

  commitRef.current = () => {
    clearPendingTimer(timer);
    const next = latestText.current;
    if (disabledRef.current || next === committedText.current) return;
    committedText.current = next;
    onChangeRef.current({ ...editorRef.current, text: next });
  };

  cancelRef.current = () => {
    clearPendingTimer(timer);
    latestText.current = committedText.current;
    setLocalText(committedText.current);
  };

  useEffect(() => textarea.current?.focus(), []);

  useEffect(() => {
    if (!sameEditorIdentity(identity.current, editor)) {
      identity.current = editor;
      clearPendingTimer(timer);
      syncedText.current = editor.text;
      committedText.current = editor.text;
      latestText.current = editor.text;
      setLocalText(editor.text);
      return;
    }
    if (editor.text === syncedText.current) return;
    syncedText.current = editor.text;
    if (editor.text === committedText.current) return;
    clearPendingTimer(timer);
    committedText.current = editor.text;
    latestText.current = editor.text;
    setLocalText(editor.text);
  }, [editor]);

  useEffect(() => {
    if (!isDisabled) return;
    clearPendingTimer(timer);
    latestText.current = committedText.current;
    setLocalText(previous =>
      previous === committedText.current ? previous : committedText.current
    );
  }, [isDisabled]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const commitPending = () => commitRef.current();
    const commitIfHidden = () => {
      if (document.visibilityState === 'hidden') commitRef.current();
    };
    window.addEventListener('pagehide', commitPending);
    document.addEventListener('visibilitychange', commitIfHidden);
    return () => {
      window.removeEventListener('pagehide', commitPending);
      document.removeEventListener('visibilitychange', commitIfHidden);
    };
  }, []);

  useEffect(() => {
    if (!controls) return;
    const handle: WorktreeReviewCommentFormControls = {
      flush: () => commitRef.current(),
      cancel: () => cancelRef.current(),
    };
    controls.current = handle;
    return () => {
      if (controls.current === handle) controls.current = null;
    };
  }, [controls]);

  useEffect(
    () => () => {
      const activeEditor = activeEditorRef.current;
      const current = activeEditor?.current;
      if (activeEditor && (!current || !sameEditorIdentity(current, editorRef.current))) {
        clearPendingTimer(timer);
        return;
      }
      commitRef.current();
    },
    []
  );

  const tooLong = localText.length > MAX_WORKTREE_REVIEW_COMMENT_LENGTH;
  const fieldError = tooLong
    ? `Use no more than ${MAX_WORKTREE_REVIEW_COMMENT_LENGTH} characters.`
    : error;
  return (
    <div className={containerClassName}>
      {header}
      <form
        className={formClassName}
        onSubmit={event => {
          event.preventDefault();
          if (isDisabled || !localText.trim() || tooLong) return;
          commitRef.current();
          onSave();
        }}
      >
        <div className="space-y-2">
          <Label htmlFor={`${id}-text`}>Comment</Label>
          <Textarea
            ref={textarea}
            id={`${id}-text`}
            className={textareaClassName}
            rows={4}
            value={localText}
            maxLength={MAX_WORKTREE_REVIEW_COMMENT_LENGTH}
            disabled={isDisabled}
            aria-invalid={Boolean(fieldError)}
            aria-describedby={`${id}-error`}
            onChange={event => {
              if (disabledRef.current) return;
              const next = event.target.value;
              setLocalText(next);
              latestText.current = next;
              clearPendingTimer(timer);
              timer.current = setTimeout(() => {
                timer.current = null;
                commitRef.current();
              }, COMMENT_COMMIT_DEBOUNCE_MS);
            }}
            onBlur={event => {
              const relatedTarget = event.relatedTarget as {
                closest?: (selector: string) => unknown;
              } | null;
              const skipCommit =
                skipBlurCommit.current ||
                Boolean(relatedTarget?.closest?.('[data-worktree-review-cancel]'));
              skipBlurCommit.current = false;
              if (!skipCommit) commitRef.current();
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
          <p
            id={`${id}-error`}
            role={fieldError ? 'alert' : undefined}
            className="text-destructive text-sm"
          >
            {fieldError}
          </p>
        </div>
        {disabledReason && (
          <p role="status" className="text-muted-foreground text-sm">
            {disabledReason}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            data-worktree-review-cancel=""
            onMouseDown={() => {
              skipBlurCommit.current = true;
            }}
            onMouseLeave={() => {
              skipBlurCommit.current = false;
            }}
            onClick={() => {
              skipBlurCommit.current = false;
              cancelRef.current();
              onChange(null);
            }}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            className="min-h-11"
            disabled={isDisabled || !localText.trim() || tooLong}
          >
            Save
          </Button>
        </div>
      </form>
    </div>
  );
}
