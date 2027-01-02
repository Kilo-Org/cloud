import ar from '@/i18n/locales/ar.json';
import en from '@/i18n/locales/en.json';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FormField } from './form-field';
import { AccessibleStatus } from './accessible-status';
import { act, TestRenderer } from '@/test/renderer';
import { i18n } from '@/i18n';
import { lightColors } from '@/lib/hooks/theme-colors.generated';

const rtl = vi.hoisted(() => ({ isRTL: false }));
// Mutable so a suite can prove the placeholder follows the active palette. The
// inset is palette-independent; every suite resets the mock to the light tokens.
const appearance = vi.hoisted((): { colors: Record<string, string> } => ({ colors: {} }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  View: 'View',
  TextInput: 'TextInput',
  I18nManager: {
    get isRTL() {
      return rtl.isRTL;
    },
  },
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => appearance.colors,
}));
vi.mock('@/lib/a11y/status-announcement', () => ({ useStatusAnnouncement: vi.fn() }));

appearance.colors = lightColors;

describe('form-field.base', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

  afterEach(() => {
    rtl.isRTL = false;
    appearance.colors = lightColors;
    act(() => {
      renderer?.unmount();
    });
  });

  /**
   * Flattens the field's nested style array the way React Native does, without
   * `StyleSheet` (the `react-native` mock above does not provide it).
   */
  function flattenStyle(style: unknown): Record<string, unknown> {
    const merged: Record<string, unknown> = {};
    for (const entry of Array.isArray(style) ? style : [style]) {
      if (Array.isArray(entry)) {
        Object.assign(merged, flattenStyle(entry));
      } else if (typeof entry === 'object' && entry !== null) {
        Object.assign(merged, entry);
      }
    }
    return merged;
  }

  describe('FormField errors known from elsewhere', () => {
    const label = i18n.t('login.emailAddress');
    const ownError = i18n.t('login.pleaseEnterEmail');
    const submittedError = i18n.t('authErrors.invalidEmail');

    function mount(props: { error?: string }) {
      act(() => {
        renderer = TestRenderer.create(
          createElement(FormField, {
            label,
            validate: (value: string) => (value === '' ? ownError : null),
            ...props,
          })
        );
      });
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      return renderer;
    }

    function shownError(mounted: TestRenderer.ReactTestRenderer) {
      const texts = mounted.root.findByType(AccessibleStatus).findAllByType('Text');
      return texts.map(node => node.props.children);
    }

    function inputHandlers(mounted: TestRenderer.ReactTestRenderer) {
      return mounted.root.findByType('TextInput').props as {
        onBlur: (event: unknown) => void;
        onChangeText: (value: string) => void;
      };
    }

    it('shows a rejected submit before the field has been blurred', () => {
      const mounted = mount({ error: submittedError });
      expect(shownError(mounted)).toEqual([submittedError]);
      expect(mounted.root.findByType('TextInput').props.className).toContain('border-destructive');
    });

    it("lets the field's own rule speak first once it has something to say", () => {
      const mounted = mount({ error: submittedError });
      act(() => {
        inputHandlers(mounted).onBlur({});
      });
      expect(shownError(mounted)).toEqual([ownError]);
    });

    it('returns to the externally known error once the value satisfies the rule', () => {
      const mounted = mount({ error: submittedError });
      act(() => {
        inputHandlers(mounted).onBlur({});
      });
      act(() => {
        inputHandlers(mounted).onChangeText('dev@example.com');
      });
      expect(shownError(mounted)).toEqual([submittedError]);
    });
  });

  describe('FormField validation while typing', () => {
    const label = i18n.t('login.emailAddress');
    const ownError = i18n.t('authErrors.invalidEmail');
    const validEmail = 'dev@example.com';

    function mount(props: { validateWhileTyping?: boolean } = {}) {
      act(() => {
        renderer = TestRenderer.create(
          createElement(FormField, {
            label,
            validate: (value: string) => (value === validEmail ? null : ownError),
            ...props,
          })
        );
      });
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      return renderer;
    }

    function shownError(mounted: TestRenderer.ReactTestRenderer) {
      return mounted.root
        .findByType(AccessibleStatus)
        .findAllByType('Text')
        .map(node => node.props.children);
    }

    function inputHandlers(mounted: TestRenderer.ReactTestRenderer) {
      return mounted.root.findByType('TextInput').props as {
        onBlur: (event: unknown) => void;
        onChangeText: (value: string) => void;
      };
    }

    it('shows the rule on a non-empty invalid value without a blur', () => {
      const mounted = mount({ validateWhileTyping: true });
      act(() => {
        inputHandlers(mounted).onChangeText('dev@example');
      });
      expect(shownError(mounted)).toEqual([ownError]);
    });

    it('waits for the first blur while the value is empty', () => {
      const mounted = mount({ validateWhileTyping: true });
      act(() => {
        inputHandlers(mounted).onChangeText('');
      });
      expect(shownError(mounted)).toEqual([]);
      act(() => {
        inputHandlers(mounted).onBlur({});
      });
      expect(shownError(mounted)).toEqual([ownError]);
    });

    it('clears the message once the typed value becomes valid', () => {
      const mounted = mount({ validateWhileTyping: true });
      act(() => {
        inputHandlers(mounted).onChangeText('dev@example');
      });
      act(() => {
        inputHandlers(mounted).onChangeText(validEmail);
      });
      expect(shownError(mounted)).toEqual([]);
    });

    it('keeps blur-only validation for a field that does not opt in', () => {
      const mounted = mount();
      act(() => {
        inputHandlers(mounted).onChangeText('dev@example');
      });
      expect(shownError(mounted)).toEqual([]);
    });
  });

  describe('FormField direction-aware content alignment', () => {
    function mountInput(props: { style?: { textAlign: 'center' }; textAlign?: 'center' } = {}) {
      act(() => {
        renderer = TestRenderer.create(
          createElement(FormField, { label: i18n.t('login.emailAddress'), ...props })
        );
      });
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      return renderer.root.findByType('TextInput');
    }

    function textAlign(input: TestRenderer.ReactTestInstance): unknown {
      return flattenStyle(input.props.style).textAlign;
    }

    it('right-aligns the field content in a right-to-left interface', () => {
      // The label mirrors to the right edge with the rest of the RTL layout, so
      // the value must sit on the same side even when it is Latin (an email
      // address, whose own strong direction would otherwise stay left).
      rtl.isRTL = true;
      expect(textAlign(mountInput())).toBe('right');
    });

    it('leaves the field alignment to the caller in a left-to-right interface', () => {
      rtl.isRTL = false;
      expect(textAlign(mountInput())).toBeUndefined();
    });

    it('keeps an explicit caller alignment after the RTL default', () => {
      rtl.isRTL = true;
      expect(textAlign(mountInput({ style: { textAlign: 'center' } }))).toBe('center');
    });

    it('keeps an explicit caller alignment passed as a prop after the RTL default', () => {
      // The shared field threads a `textAlign` prop straight to `Input`, so the
      // prop channel must survive the RTL default exactly like the style channel.
      rtl.isRTL = true;
      expect(textAlign(mountInput({ textAlign: 'center' }))).toBe('center');
    });
  });

  describe('FormField multiline accessible name', () => {
    const label = 'Environment (JSON)';
    const placeholder = '{\n  "API_KEY": "sk-..."\n}';

    function mountMultiline(props: { required?: boolean; error?: string } = {}) {
      act(() => {
        renderer = TestRenderer.create(
          createElement(FormField, { label, placeholder, multiline: true, ...props })
        );
      });
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      return renderer.root.findByType('TextInput');
    }

    it('names the field by its label and keeps the example as the placeholder', () => {
      const input = mountMultiline();

      // A text area reads its example inside the box, not as part of its name:
      // the name must not change once the person types over the example.
      expect(input.props.accessibilityLabel).toBe(label);
      expect(input.props.placeholder).toBe(placeholder);
      expect(input.props.multiline).toBe(true);
    });

    it('appends the required and error state to the name, never the example', () => {
      const rawError = i18n.t('login.pleaseEnterEmail');
      const error = i18n.t('common.error', { error: rawError });
      const input = mountMultiline({ required: true, error: rawError });

      expect(input.props.accessibilityLabel).toBe(
        [label, i18n.t('common.required'), error].join(', ')
      );
      expect(input.props.accessibilityLabel).not.toContain('API_KEY');
      expect(input.props.placeholder).toBe(placeholder);
    });
  });

  describe('FormField label-to-input gap', () => {
    function mountField(gapClassName?: string) {
      act(() => {
        renderer = TestRenderer.create(
          createElement(FormField, {
            label: i18n.t('login.emailAddress'),
            ...(gapClassName === undefined ? {} : { gapClassName }),
          })
        );
      });
      if (!renderer) {
        throw new Error('renderer was not created');
      }
      // The block root carries `gap-1.5`; the wrapper carries the caller's gap
      // class and wraps the label row and the input. `findAllByType` is
      // self-inclusive and pre-order, so the root can also match the default
      // class — exclude it to hold the pair's own node.
      const root = renderer.root.findByType('View');
      const wrapper = root
        .findAllByType('View')
        .find(
          node => node !== root && String(node.props.className) === (gapClassName ?? 'gap-1.5')
        );
      if (wrapper === undefined) {
        throw new Error('the label-to-input wrapper was not rendered');
      }
      return { root, wrapper };
    }

    it('keeps the compact default on the label-to-input pair', () => {
      // An ordinary field's label row and input sit one small gap apart: the
      // wrapper's own default is the compact gap, distinct from the block
      // root's gap to the message slot below.
      const { root, wrapper } = mountField();
      expect(wrapper).not.toBe(root);
      expect(String(wrapper.props.className)).toContain('gap-1.5');
      expect(String(root.props.className)).toContain('gap-1.5');
    });

    it('puts the caller gap on the label-to-input pair only', () => {
      // A screen whose row controls hover over the label line passes
      // COMMAND_ROW_FIELD_GAP_CLASS so the controls' touch band ends above the
      // input's edge. The class lands on the wrapper around the label row and
      // the input; the block root keeps `gap-1.5`, so an error or reserved
      // message below the input keeps the ordinary spacing.
      const { root, wrapper } = mountField('gap-y-[16px]');
      expect(String(wrapper.props.className)).toBe('gap-y-[16px]');
      expect(String(root.props.className)).toBe('gap-1.5');
    });
  });
});

describe('form-field.slot', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

  afterEach(() => {
    rtl.isRTL = false;
    appearance.colors = lightColors;
    act(() => {
      renderer?.unmount();
    });
  });

  /** Focuses the field's input, the state that opens the reserved slot. */
  function focusInput(mounted: TestRenderer.ReactTestRenderer): void {
    const inputProps = mounted.root.findByType('TextInput').props as {
      onFocus: (event: unknown) => void;
    };
    act(() => {
      inputProps.onFocus({});
    });
  }

  /** The reserved-slot nodes, present only once the field is focused or in error. */
  function slot(mounted: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
    return mounted.root.findAllByProps({ importantForAccessibility: 'no-hide-descendants' });
  }

  /** Renders `FormField` with these props and asserts the mount took. */
  function mountField(
    props: React.ComponentProps<typeof FormField>
  ): TestRenderer.ReactTestRenderer {
    act(() => {
      renderer = TestRenderer.create(createElement(FormField, props));
    });
    if (!renderer) {
      throw new Error('renderer was not created');
    }
    return renderer;
  }

  describe('FormField reserved validation space', () => {
    it.each([
      ['English', en],
      ['Arabic', ar],
    ] as const)(
      'hides reserved messages and announces errors through recovery in %s',
      (_language, catalog) => {
        const reserveErrorMessages = [
          catalog.login.pleaseEnterEmail,
          catalog.authErrors.invalidRequest,
          catalog.authErrors.invalidEmail,
        ];
        const props = { label: catalog.login.emailAddress, reserveErrorMessages };
        const mounted = mountField(props);

        // The slot exists only once the field is focused or in error, so the
        // announce-through-recovery walk below runs with the field focused.
        focusInput(mounted);
        const reserved = slot(mounted);
        expect(reserved).toHaveLength(1);
        const reservedNode = reserved[0];
        if (!reservedNode) {
          throw new Error('the focused field reserved no slot');
        }
        expect(reservedNode.props.pointerEvents).toBe('none');
        expect(reservedNode.props.accessibilityElementsHidden).toBe(true);
        expect(mounted.root.findByType(AccessibleStatus).findAllByType('Text')).toHaveLength(0);

        for (const error of [...reserveErrorMessages, undefined]) {
          act(() => {
            mounted.update(createElement(FormField, { ...props, error }));
          });
          const status = mounted.root.findByType(AccessibleStatus);
          expect(status.findAllByType('Text').map(node => node.props.children)).toEqual(
            error ? [error] : []
          );
          const input = mounted.root.findByType('TextInput');
          if (error) {
            expect(input.props.accessibilityLabel).toContain(error);
            expect(status.findByType('Text').props.accessibilityLiveRegion).toBe('polite');
          } else {
            expect(input.props.accessibilityLabel).toBe(props.label);
          }
        }
      }
    );

    it('preserves the unreserved behavior for other fields', () => {
      const mounted = mountField({
        label: i18n.t('login.emailAddress'),
        error: i18n.t('login.pleaseEnterEmail'),
      });
      expect(slot(mounted)).toHaveLength(0);
      expect(mounted.root.findByType(AccessibleStatus).findByType('Text').props.children).toBe(
        i18n.t('login.pleaseEnterEmail')
      );
    });

    it('reserves the slot from the first render when the caller opts out', () => {
      const mounted = mountField({
        label: i18n.t('login.emailAddress'),
        reserveErrorMessages: [i18n.t('login.pleaseEnterEmail')],
        alwaysReserve: true,
      });
      // The async-error and autoFocus flows shift layout when the slot mounts
      // late, so those callers reserve permanently and pay the idle line.
      expect(slot(mounted)).toHaveLength(1);
    });

    it('opens the slot at the first focus and keeps it after blurs', () => {
      const ownError = i18n.t('login.pleaseEnterEmail');
      const mounted = mountField({
        label: i18n.t('login.emailAddress'),
        reserveErrorMessages: [ownError],
        validate: (value: string) => (value === '' ? ownError : null),
      });
      const input = mounted.root.findByType('TextInput').props as {
        onBlur: (event: unknown) => void;
        onChangeText: (value: string) => void;
      };

      // An untouched form keeps the section rhythm of the screen it sits on.
      expect(slot(mounted)).toHaveLength(0);
      // The slot opens on focus and stays: a focus/blur cycle grows the form
      // once instead of moving the content below the field on every blur.
      focusInput(mounted);
      expect(slot(mounted)).toHaveLength(1);
      // After a blur that leaves an error showing, the slot stays with it.
      act(() => {
        input.onBlur({});
      });
      expect(slot(mounted)).toHaveLength(1);
      expect(mounted.root.findByType(AccessibleStatus).findByType('Text').props.children).toBe(
        ownError
      );
      // A later blur of a valid field keeps the line; the form never shrinks back.
      act(() => {
        const typing = mounted.root.findByType('TextInput').props as {
          onChangeText: (value: string) => void;
        };
        typing.onChangeText('dev@example.com');
      });
      expect(mounted.root.findByType(AccessibleStatus).findAllByType('Text')).toHaveLength(0);
      act(() => {
        input.onBlur({});
      });
      expect(slot(mounted)).toHaveLength(1);
      expect(mounted.root.findByType(AccessibleStatus).findAllByType('Text')).toHaveLength(0);
    });
  });
});
