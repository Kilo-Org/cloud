'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MAX_WORKTREE_REVIEW_COMMENT_LENGTH, sameWorktreeReviewCapture } from './worktree-review';
import type { WorktreeReviewEditor } from './worktree-review-bindings';
import { useWorktreeReviewDraft, type WorktreeReviewDraftControls } from './useWorktreeReviewDraft';

export type WorktreeReviewCommentFormControls = WorktreeReviewDraftControls;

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
  const skipBlurCommit = useRef(false);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const activeEditorRef = useRef(activeEditor);
  activeEditorRef.current = activeEditor;
  const draft = useWorktreeReviewDraft({
    value: editor.text,
    identity: editor,
    sameIdentity: sameEditorIdentity,
    disabled: isDisabled,
    onCommit: text => onChange({ ...editorRef.current, text }),
    controls,
    flushOnUnmount: () => {
      const active = activeEditorRef.current;
      const current = active?.current;
      return !active || Boolean(current && sameEditorIdentity(current, editorRef.current));
    },
  });

  useEffect(() => textarea.current?.focus(), []);

  const tooLong = draft.value.length > MAX_WORKTREE_REVIEW_COMMENT_LENGTH;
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
          if (isDisabled || !draft.value.trim() || tooLong) return;
          draft.flush();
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
            value={draft.value}
            maxLength={MAX_WORKTREE_REVIEW_COMMENT_LENGTH}
            disabled={isDisabled}
            aria-invalid={Boolean(fieldError)}
            aria-describedby={`${id}-error`}
            onChange={event => draft.onChange(event.target.value)}
            onBlur={event => {
              const relatedTarget = event.relatedTarget as {
                closest?: (selector: string) => unknown;
              } | null;
              const skipCommit =
                skipBlurCommit.current ||
                Boolean(relatedTarget?.closest?.('[data-worktree-review-cancel]'));
              skipBlurCommit.current = false;
              if (!skipCommit) draft.flush();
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
              draft.cancel();
              onChange(null);
            }}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            className="min-h-11"
            disabled={isDisabled || !draft.value.trim() || tooLong}
          >
            Save
          </Button>
        </div>
      </form>
    </div>
  );
}
