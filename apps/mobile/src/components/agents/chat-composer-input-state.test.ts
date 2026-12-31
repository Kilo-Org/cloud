import { describe, expect, it } from 'vitest';

import {
  resolveChatComposerControlState,
  resolveChatComposerToolbarLock,
} from './chat-composer-input-state';

// Every test starts from a writable idle composer and overrides only the field
// under test, so each case names the inputs that matter to its assertion.
const baseInput = {
  attachmentsCount: 0,
  sendableAttachmentsCount: 0,
  attachmentMax: 5,
  disabled: false,
  hasText: false,
  isFocused: false,
  isSending: false,
  isUploading: false,
  hasFailedAttachments: false,
  voiceInputActive: false,
};

describe('resolveChatComposerControlState', () => {
  it('disables nothing and allows sending when idle with text and no voice session', () => {
    const state = resolveChatComposerControlState({ ...baseInput, hasText: true });

    expect(state).toEqual({
      canSend: true,
      hasSendableContent: true,
      inputEditable: true,
      inputAccessibilityDisabled: false,
      paperclipDisabled: false,
      showToolbar: true,
      toolbarDisabled: false,
      voiceDisabled: false,
    });
  });

  it('collapses send, voice, the toolbar and the input when the composer is disabled', () => {
    const state = resolveChatComposerControlState({ ...baseInput, disabled: true, hasText: true });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(true);
    expect(state.toolbarDisabled).toBe(true);
    expect(state.voiceDisabled).toBe(true);
    expect(state.inputEditable).toBe(false);
    expect(state.inputAccessibilityDisabled).toBe(true);
  });

  // A non-editable TextInput resigns first responder on both platforms, which
  // drops the keyboard while the send is still in flight and leaves the reader
  // to reopen it to keep typing (video V1 ~4.4s and ~18.9s). The composer's own
  // in-flight send gates send, voice, the toolbar and the paperclip; a second
  // message is kept out by the submit lock, not by taking the input away.
  it('keeps the input editable while the composer is sending', () => {
    const state = resolveChatComposerControlState({ ...baseInput, isSending: true, hasText: true });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(true);
    expect([state.inputEditable, state.inputAccessibilityDisabled]).toEqual([true, false]);
    expect([state.toolbarDisabled, state.voiceDisabled, state.paperclipDisabled]).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('keeps the input editable, hides the toolbar, and gates send while the session cannot send', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      sendDisabled: true,
      hasText: true,
    });

    // The reader types the next message beside the error's Retry; sending, the
    // toolbar, and voice wait for the session to recover.
    expect([state.inputEditable, state.inputAccessibilityDisabled]).toEqual([true, false]);
    expect(state.hasSendableContent).toBe(true);
    expect([state.canSend, state.toolbarDisabled, state.voiceDisabled]).toEqual([
      false,
      true,
      true,
    ]);
    expect(state.paperclipDisabled).toBe(true);
    expect(state.showToolbar).toBe(false);
  });

  it('hides the toolbar while send-gated even when focused or holding text', () => {
    for (const override of [
      { sendDisabled: true },
      { disabled: true },
      { sendDisabled: true, isFocused: true },
      { disabled: true, hasText: true, isFocused: true },
    ]) {
      const state = resolveChatComposerControlState({ ...baseInput, ...override, hasText: true });

      expect(state.showToolbar).toBe(false);
    }
  });

  it('keeps the input editable and toolbar enabled while streaming when text is present', () => {
    const state = resolveChatComposerControlState({ ...baseInput, hasText: true });

    expect(state.inputEditable).toBe(true);
    expect(state.inputAccessibilityDisabled).toBe(false);
    expect(state.toolbarDisabled).toBe(false);
    expect(state.voiceDisabled).toBe(false);
    expect(state.canSend).toBe(true);
    expect(state.hasSendableContent).toBe(true);
  });

  it('keeps the input editable while streaming with an empty draft (canSend stays false)', () => {
    const state = resolveChatComposerControlState(baseInput);

    expect(state.inputEditable).toBe(true);
    expect(state.inputAccessibilityDisabled).toBe(false);
    expect(state.toolbarDisabled).toBe(false);
    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(false);
  });

  it('still blocks send mid-stream when the parent disabled flag is on (e.g. read-only or capability gate)', () => {
    const state = resolveChatComposerControlState({ ...baseInput, disabled: true, hasText: true });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(true);
    expect(state.inputEditable).toBe(false);
    expect(state.toolbarDisabled).toBe(true);
  });

  it('does not allow send when the draft is empty and no attachment is ready', () => {
    const state = resolveChatComposerControlState({ ...baseInput, attachmentsCount: 2 });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(false);
    expect(state.toolbarDisabled).toBe(false);
    expect(state.showToolbar).toBe(true);
  });

  it('allows send when the draft is empty and at least one attachment is ready', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      attachmentsCount: 1,
      sendableAttachmentsCount: 1,
    });

    expect(state.canSend).toBe(true);
    expect(state.hasSendableContent).toBe(true);
    expect(state.toolbarDisabled).toBe(false);
    expect(state.showToolbar).toBe(true);
  });

  it('allows send with text and no attachments', () => {
    const state = resolveChatComposerControlState({ ...baseInput, hasText: true });

    expect(state.canSend).toBe(true);
    expect(state.hasSendableContent).toBe(true);
  });

  it('blocks send while an upload is in flight, even with text and sendable attachments', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      attachmentsCount: 1,
      sendableAttachmentsCount: 1,
      hasText: true,
      isUploading: true,
    });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(true);
    expect(state.toolbarDisabled).toBe(false);
    expect(state.inputEditable).toBe(true);
  });

  it('gates send on a failed attachment chip while sendable content remains', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      attachmentsCount: 1,
      sendableAttachmentsCount: 1,
      hasText: true,
      hasFailedAttachments: true,
    });

    expect(state.canSend).toBe(false);
    expect(state.hasSendableContent).toBe(true);
  });

  it('keeps the toolbar visible when focused, has text, has attachments, or voice is active', () => {
    expect(resolveChatComposerControlState({ ...baseInput, isFocused: true }).showToolbar).toBe(
      true
    );
    expect(resolveChatComposerControlState({ ...baseInput, hasText: true }).showToolbar).toBe(true);
    expect(resolveChatComposerControlState({ ...baseInput, attachmentsCount: 1 }).showToolbar).toBe(
      true
    );
    expect(
      resolveChatComposerControlState({ ...baseInput, voiceInputActive: true }).showToolbar
    ).toBe(true);
    expect(resolveChatComposerControlState(baseInput).showToolbar).toBe(false);
  });

  it('disables the paperclip when at or above the attachment cap', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      attachmentsCount: 5,
      sendableAttachmentsCount: 5,
      hasText: true,
    });

    expect(state.paperclipDisabled).toBe(true);
  });

  it('disables the paperclip while the composer is in a toolbar-disabled state', () => {
    const state = resolveChatComposerControlState({ ...baseInput, isSending: true, hasText: true });

    expect(state.paperclipDisabled).toBe(true);
  });

  it('disables the paperclip but keeps the input editable while this owner is voice active', () => {
    const state = resolveChatComposerControlState({
      ...baseInput,
      voiceInputActive: true,
      hasText: true,
    });

    expect(state.paperclipDisabled).toBe(true);
    expect(state.inputEditable).toBe(true);
    expect(state.inputAccessibilityDisabled).toBe(false);
  });

  it('leaves voice enabled (only toolbar gates it) when the composer is otherwise ready', () => {
    const state = resolveChatComposerControlState(baseInput);

    expect(state.voiceDisabled).toBe(false);
  });

  it('derives toolbar and voice locks from the shared gate for every input combination', () => {
    for (const disabled of [false, true]) {
      for (const sendDisabled of [undefined, false, true]) {
        for (const isSending of [false, true]) {
          const lock = resolveChatComposerToolbarLock({ disabled, sendDisabled, isSending });
          const state = resolveChatComposerControlState({
            ...baseInput,
            disabled,
            sendDisabled,
            isSending,
          });

          expect(lock.toolbarDisabled).toBe(disabled || (sendDisabled ?? false) || isSending);
          expect(lock.voiceDisabled).toBe(lock.toolbarDisabled);
          expect(state.toolbarDisabled).toBe(lock.toolbarDisabled);
          expect(state.voiceDisabled).toBe(lock.voiceDisabled);
        }
      }
    }
  });
});
