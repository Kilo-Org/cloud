import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { I18nManager, Platform } from 'react-native';
import {
  type AccessibilityLabels,
  EnrichedMarkdownText,
  type MarkdownStyle,
} from 'react-native-enriched-markdown';
import { useTranslation } from 'react-i18next';

import { ImageViewer } from '@/components/ui/image-viewer';
import { TOKEN_DARK_LIGHT } from '@/lib/pr-review/diff/syntax-colors';

import {
  type MarkdownCopyCodeHandler,
  type MarkdownLinkLongPressHandler,
  type MarkdownLinkPressHandler,
} from './markdown-handlers';
import {
  requestMarkdownImageTrust,
  subscribeMarkdownImageLoadAllowed,
} from './markdown-image-confirm';
import {
  findMarkdownImagesIncremental,
  gateMarkdownImages,
  htmlImagesToMarkdown,
  isMarkdownImageDisplayable,
  type MarkdownImagesSnapshot,
  parseImageLoadUrl,
} from './markdown-image-gate';
import { markdownImageFilename, resolveMarkdownImageSrc } from './markdown-image-src';
import { confirmAndOpenMarkdownLink } from './markdown-link-confirm';
import { getMarkdownHeadingStyles, type MarkdownPalette } from './markdown-palette';
import { type MarkdownRtlSnapshot, rtlListItemsIncremental } from './markdown-rtl-list-items';
import { useLatestRef } from './use-latest-ref';

type MarkdownEnrichedProps = {
  value: string;
  palette: MarkdownPalette;
  /** Base direction of the document body; see `MarkdownTextProps`. */
  documentDirection?: 'ltr';
  /** Align paragraphs and headings to the interface start edge; see `MarkdownTextProps`. */
  alignToInterface?: boolean;
  selectable: boolean;
  onLongPressLink?: MarkdownLinkLongPressHandler;
  onPressLink?: MarkdownLinkPressHandler;
  onCopyCode?: MarkdownCopyCodeHandler;
};

const CODE_FONT = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

const BODY_LINE_HEIGHT = 24;

function enrichedStyle(palette: MarkdownPalette, alignToInterface: boolean): MarkdownStyle {
  const { textColor, mutedTextColor, codeBackground, borderColor } = palette;
  const half = palette.codeTokenScheme === 'onLight' ? 'light' : 'dark';
  const headings = getMarkdownHeadingStyles(palette);
  // The native renderer's `right` alignment is the physical right edge on
  // both platforms, which is the interface's start edge in a right-to-left
  // interface. Only a card body asks for it; chat copy keeps its per-paragraph
  // direction so English replies keep their left edge.
  const interfaceAlignment =
    alignToInterface && I18nManager.isRTL ? { textAlign: 'right' as const } : {};
  // The native renderer resolves each paragraph's direction from its first
  // strong character. That is the rule for markdown, which is always copy the
  // app did not write: an English reply keeps its left edge and the punctuation
  // that ends it inside a right-to-left interface, and an Arabic one still sits
  // on the right. Naming the interface's start edge instead right-aligned the
  // English and left the punctuation of a wrapped line at the wrong end.
  const heading = (level: keyof typeof headings) => {
    const style = headings[level];
    return {
      color: style.color,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      marginTop: style.marginTop,
      marginBottom: style.marginBottom,
      ...interfaceAlignment,
    };
  };
  return {
    // No top margin: the library puts a leading margin on the first block as a
    // spacer line, and its measure reads any second line as wrapped text and
    // takes the full width, so a short user bubble filled its maximum width.
    // The bottom margin alone keeps the gap between paragraphs.
    paragraph: {
      color: textColor,
      fontSize: 16,
      lineHeight: BODY_LINE_HEIGHT,
      marginTop: 0,
      marginBottom: 4,
      ...interfaceAlignment,
    },
    h1: heading('h1'),
    h2: heading('h2'),
    h3: heading('h3'),
    h4: heading('h4'),
    h5: heading('h5'),
    h6: heading('h6'),
    strong: { color: textColor, fontWeight: 'bold' },
    em: { color: textColor, fontStyle: 'italic' },
    strikethrough: { color: mutedTextColor },
    link: { color: textColor, underline: true },
    code: {
      fontFamily: CODE_FONT,
      fontSize: 14,
      color: textColor,
      backgroundColor: codeBackground,
      borderColor: codeBackground,
    },
    codeBlock: {
      fontFamily: CODE_FONT,
      fontSize: 14,
      color: textColor,
      backgroundColor: codeBackground,
      borderColor: codeBackground,
      borderRadius: 8,
      padding: 12,
      marginTop: 4,
      marginBottom: 4,
      syntaxColors: {
        keyword: TOKEN_DARK_LIGHT.keyword[half],
        operator: TOKEN_DARK_LIGHT.operator[half],
        string: TOKEN_DARK_LIGHT.string[half],
        number: TOKEN_DARK_LIGHT.number[half],
        constant: TOKEN_DARK_LIGHT.literal[half],
        comment: TOKEN_DARK_LIGHT.comment[half],
        function: TOKEN_DARK_LIGHT.function[half],
        type: TOKEN_DARK_LIGHT.type[half],
        property: TOKEN_DARK_LIGHT.property[half],
        tag: TOKEN_DARK_LIGHT.tag[half],
        attribute: TOKEN_DARK_LIGHT.attribute[half],
      },
    },
    // The library's quote, bullet and table-row defaults are light-theme
    // colors; every surface color here comes from the palette so dark mode
    // and the colored user bubbles stay readable.
    blockquote: {
      borderColor,
      borderWidth: 3,
      gapWidth: 12,
      color: textColor,
      backgroundColor: 'transparent',
    },
    list: {
      color: textColor,
      fontSize: 16,
      lineHeight: BODY_LINE_HEIGHT,
      markerColor: textColor,
      bulletColor: textColor,
    },
    thematicBreak: { color: borderColor, height: 1, marginTop: 8, marginBottom: 8 },
    table: {
      color: textColor,
      fontSize: 15,
      borderColor,
      borderWidth: 1,
      borderRadius: 6,
      headerTextColor: textColor,
      headerBackgroundColor: codeBackground,
      rowEvenBackgroundColor: 'transparent',
      rowOddBackgroundColor: 'transparent',
    },
  };
}

/**
 * One markdown run rendered as native text by `react-native-enriched-markdown`.
 * Images the reader has not allowed are rewritten before the native view sees
 * them (`markdown-image-gate`), so it never fetches an untrusted image.
 */
export const MarkdownEnriched = memo(function MarkdownEnriched({
  value: source,
  palette,
  documentDirection,
  alignToInterface = false,
  selectable,
  onLongPressLink,
  onPressLink,
  onCopyCode,
}: Readonly<MarkdownEnrichedProps>) {
  const { t } = useTranslation();
  const [viewer, setViewer] = useState<{ uri: string; filename: string } | null>(null);
  // Markdown is always copy the app did not write, so every block keeps the
  // renderer's own per-paragraph direction (`enrichedStyle`).
  const markdownStyle = useMemo(
    () => enrichedStyle(palette, alignToInterface),
    [palette, alignToInterface]
  );
  // The renderer's own screen-reader strings (table rows, list items,
  // blockquotes, math, and the iOS rotor) so a translation is spoken in the
  // app language instead of the library's English default. `t` changes
  // identity on a language switch, so this memo tracks the app language.
  const accessibilityLabels = useMemo<AccessibilityLabels>(
    () => ({
      list: {
        bulletPoint: t('common.markdownA11y.list.bulletPoint'),
        nestedBulletPoint: t('common.markdownA11y.list.nestedBulletPoint'),
        orderedItem: t('common.markdownA11y.list.orderedItem'),
        nestedOrderedItem: t('common.markdownA11y.list.nestedOrderedItem'),
      },
      blockquote: {
        quote: t('common.markdownA11y.blockquote.quote'),
        nestedQuote: t('common.markdownA11y.blockquote.nestedQuote'),
      },
      table: { row: t('common.markdownA11y.table.row') },
      math: { equation: t('common.markdownA11y.math.equation') },
      rotor: {
        headings: t('common.markdownA11y.rotor.headings'),
        links: t('common.markdownA11y.rotor.links'),
        images: t('common.markdownA11y.rotor.images'),
      },
    }),
    [t]
  );
  const value = useMemo(() => htmlImagesToMarkdown(source), [source]);
  const imageSnapshotRef = useRef<MarkdownImagesSnapshot | undefined>(undefined);
  const images = useMemo(
    () => findMarkdownImagesIncremental(value, imageSnapshotRef.current),
    [value]
  );
  useEffect(() => {
    imageSnapshotRef.current = images.snapshot;
  }, [images]);
  // One flag per image, so trusting a host or confirming a URI re-renders
  // with the real image and a revoke gates it again.
  const displayable = useSyncExternalStore(subscribeMarkdownImageLoadAllowed, () =>
    images.map(image => (isMarkdownImageDisplayable(image.href) ? '1' : '0')).join('')
  );
  const markdown = useMemo(
    () =>
      gateMarkdownImages(
        value,
        images.filter((_, index) => displayable[index] !== '1'),
        t
      ),
    [value, images, displayable, t]
  );
  // Android resolves each paragraph from its own first strong character and
  // gives a list no alignment, so a bullet's marker and text stay on the
  // physical left. Only list items are marked to the interface start edge, and
  // only in a right-to-left interface whose document direction is not `ltr`;
  // headings, paragraphs, and other blocks keep resolving from their own first
  // strong character. The iOS renderer indents a list from the paragraph's own
  // direction, so only Android needs the mark. A body with its own base
  // direction wants its markers on the physical left, where it already puts
  // them.
  const rtlActive = Platform.OS === 'android' && I18nManager.isRTL && documentDirection !== 'ltr';
  const rtlSnapshotRef = useRef<MarkdownRtlSnapshot | undefined>(undefined);
  const rtlResult = useMemo(
    () => (rtlActive ? rtlListItemsIncremental(markdown, rtlSnapshotRef.current) : null),
    [markdown, rtlActive]
  );
  useEffect(() => {
    rtlSnapshotRef.current = rtlResult?.snapshot;
  }, [rtlResult]);
  const renderedMarkdown = rtlResult?.markdown ?? markdown;
  // Stable native callbacks and handler presence preserve the native view's
  // props across streaming appends while still dispatching to the latest host
  // callback.
  const onPressLinkRef = useLatestRef(onPressLink);
  const onLongPressLinkRef = useLatestRef(onLongPressLink);
  const onCopyCodeRef = useLatestRef(onCopyCode);
  const hasOnLongPressLink = onLongPressLink !== undefined;
  const hasOnCopyCode = onCopyCode !== undefined;
  const handleLinkPress = useCallback(
    ({ url }: { url: string }) => {
      const imageUri = parseImageLoadUrl(url);
      if (imageUri !== null) {
        requestMarkdownImageTrust(imageUri);
      } else if (onPressLinkRef.current?.(url) !== true) {
        confirmAndOpenMarkdownLink(url);
      }
    },
    [onPressLinkRef]
  );
  const handleLinkLongPress = useMemo(() => {
    if (!hasOnLongPressLink) {
      return undefined;
    }
    return ({ url }: { url: string }) => {
      onLongPressLinkRef.current?.(parseImageLoadUrl(url) ?? url);
    };
  }, [hasOnLongPressLink, onLongPressLinkRef]);
  const handleImagePress = useCallback(
    ({ url, altText }: { url: string; altText: string }) => {
      if (isMarkdownImageDisplayable(url)) {
        setViewer({
          uri: resolveMarkdownImageSrc(url),
          filename: markdownImageFilename(url, altText, t('common.image')),
        });
      }
    },
    [t]
  );
  const handleCopyPress = useMemo(() => {
    if (!hasOnCopyCode) {
      return undefined;
    }
    return ({ code }: { code: string }) => {
      onCopyCodeRef.current?.(code);
    };
  }, [hasOnCopyCode, onCopyCodeRef]);
  const closeViewer = useCallback(() => {
    setViewer(null);
  }, []);
  return (
    <>
      <EnrichedMarkdownText
        flavor="github"
        markdown={renderedMarkdown}
        markdownStyle={markdownStyle}
        accessibilityLabels={accessibilityLabels}
        selectable={selectable}
        // A long press on a message opens the host's message details; the
        // library's own block menu would open on top of it. Copy stays on the
        // fence header button.
        enableBlockContextMenu={false}
        onLinkPress={handleLinkPress}
        onLinkLongPress={handleLinkLongPress}
        onImagePress={handleImagePress}
        onCopyPress={handleCopyPress}
      />
      {viewer ? (
        <ImageViewer visible uri={viewer.uri} filename={viewer.filename} onClose={closeViewer} />
      ) : null}
    </>
  );
});
