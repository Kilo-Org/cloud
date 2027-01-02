package com.termux.view;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.Typeface;

import com.termux.terminal.TerminalBuffer;
import com.termux.terminal.TerminalEmulator;
import com.termux.terminal.TerminalRow;
import com.termux.terminal.TextStyle;

/**
 * Renderer of a {@link TerminalEmulator} into a {@link Canvas}.
 * <p/>
 * Saves font metrics, so needs to be recreated each time the typeface or font size changes.
 */
public final class TerminalRenderer {

    final int mTextSize;
    final Typeface mTypeface;
    private final Paint mTextPaint = new Paint();

    /** The width of a single mono spaced character obtained by {@link Paint#measureText(String)} on a single 'X'. */
    final float mFontWidth;
    /** The {@link Paint#getFontSpacing()}. See http://www.fampennings.nl/maarten/android/08numgrid/font.png */
    final int mFontLineSpacing;
    /** The {@link Paint#ascent()}. See http://www.fampennings.nl/maarten/android/08numgrid/font.png */
    private final int mFontAscent;
    /** The {@link #mFontLineSpacing} + {@link #mFontAscent}. */
    final int mFontLineSpacingAndAscent;

    private final float[] asciiMeasures = new float[127];

    /** Maximum number of non-ASCII code point widths kept for reuse across terminal frames. */
    private static final int GLYPH_WIDTH_CACHE_MAX_SIZE = 1024;
    /** Age after which a cached non-ASCII code point width is re-measured. */
    private static final long GLYPH_WIDTH_CACHE_TTL_NANOS = 30_000_000_000L;
    /** Open-addressed cache table size. Must be a power of two and at least twice the max cache size. */
    private static final int GLYPH_WIDTH_CACHE_TABLE_SIZE = 2048;
    private static final int GLYPH_WIDTH_CACHE_TABLE_MASK = 2047;

    // Primitive arrays keep cache hits allocation-free (code points >= 127 would box Integer keys).
    // Key 0 marks an empty slot; cached code points are always >= 127.
    private final int[] mGlyphWidthCacheKeys = new int[GLYPH_WIDTH_CACHE_TABLE_SIZE];
    private final float[] mGlyphWidthCacheValues = new float[GLYPH_WIDTH_CACHE_TABLE_SIZE];
    private final long[] mGlyphWidthCacheTimestamps = new long[GLYPH_WIDTH_CACHE_TABLE_SIZE];
    // Intrusive doubly-linked LRU list over table slots: head is most recent, tail is least recent.
    private final int[] mGlyphWidthCachePrev = new int[GLYPH_WIDTH_CACHE_TABLE_SIZE];
    private final int[] mGlyphWidthCacheNext = new int[GLYPH_WIDTH_CACHE_TABLE_SIZE];
    private int mGlyphWidthCacheSize;
    private int mGlyphWidthCacheHead = -1;
    private int mGlyphWidthCacheTail = -1;

    public TerminalRenderer(int textSize, Typeface typeface) {
        mTextSize = textSize;
        mTypeface = typeface;

        mTextPaint.setTypeface(typeface);
        mTextPaint.setAntiAlias(true);
        mTextPaint.setTextSize(textSize);

        mFontLineSpacing = (int) Math.ceil(mTextPaint.getFontSpacing());
        mFontAscent = (int) Math.ceil(mTextPaint.ascent());
        mFontLineSpacingAndAscent = mFontLineSpacing + mFontAscent;
        mFontWidth = mTextPaint.measureText("X");

        StringBuilder sb = new StringBuilder(" ");
        for (int i = 0; i < asciiMeasures.length; i++) {
            sb.setCharAt(0, (char) i);
            asciiMeasures[i] = mTextPaint.measureText(sb, 0, 1);
        }
    }

    /** Render the terminal to a canvas with at a specified row scroll, and an optional rectangular selection. */
    public final void render(TerminalEmulator mEmulator, Canvas canvas, int topRow,
                             int selectionY1, int selectionY2, int selectionX1, int selectionX2, int selectionColor) {
        final boolean reverseVideo = mEmulator.isReverseVideo();
        final int endRow = topRow + mEmulator.mRows;
        final int columns = mEmulator.mColumns;
        final int cursorCol = mEmulator.getCursorCol();
        final int cursorRow = mEmulator.getCursorRow();
        final boolean cursorVisible = mEmulator.shouldCursorBeVisible();
        final TerminalBuffer screen = mEmulator.getScreen();
        final int[] palette = mEmulator.mColors.mCurrentColors;
        final int cursorShape = mEmulator.getCursorStyle();
        final long nowNanos = System.nanoTime();

        // The emulator palette is the single source of truth for the default
        // background, including OSC 11/111 palette updates.
        canvas.drawColor(palette[reverseVideo ? TextStyle.COLOR_INDEX_FOREGROUND : TextStyle.COLOR_INDEX_BACKGROUND], PorterDuff.Mode.SRC);

        float heightOffset = mFontLineSpacingAndAscent;
        for (int row = topRow; row < endRow; row++) {
            heightOffset += mFontLineSpacing;

            final int cursorX = (row == cursorRow && cursorVisible) ? cursorCol : -1;
            int selx1 = -1, selx2 = -1;
            if (row >= selectionY1 && row <= selectionY2) {
                if (row == selectionY1) selx1 = selectionX1;
                selx2 = (row == selectionY2) ? selectionX2 : mEmulator.mColumns;
            }

            TerminalRow lineObject = screen.allocateFullLineIfNecessary(screen.externalToInternalRow(row));
            final char[] line = lineObject.mText;
            final boolean fastPathRow = !lineObject.hasNonOneWidthOrSurrogateChars();

            long lastRunStyle = 0;
            boolean lastRunInsideCursor = false;
            boolean lastRunInsideSelection = false;
            int lastRunStartColumn = -1;
            int lastRunStartIndex = 0;
            boolean lastRunFontWidthMismatch = false;
            int currentCharIndex = 0;
            float measuredWidthForRun = 0.f;

            for (int column = 0; column < columns; ) {
                final int codePoint;
                final int codePointWcWidth;
                final int charsForCodePoint;
                if (fastPathRow) {
                    currentCharIndex = column;
                    codePoint = line[column];
                    codePointWcWidth = 1;
                    charsForCodePoint = 1;
                } else {
                    currentCharIndex = lineObject.findStartOfColumn(column);
                    codePointWcWidth = lineObject.getCellWidth(column);
                    final char charAtIndex = line[currentCharIndex];
                    final boolean charIsHighsurrogate = Character.isHighSurrogate(charAtIndex);
                    charsForCodePoint = charIsHighsurrogate ? 2 : 1;
                    codePoint = charIsHighsurrogate ? Character.toCodePoint(charAtIndex, line[currentCharIndex + 1]) : charAtIndex;
                }
                final boolean insideCursor = (cursorX == column || (codePointWcWidth == 2 && cursorX == column + 1));
                final boolean insideSelection = column >= selx1 && column <= selx2;
                final long style = lineObject.getStyle(column);

                // Check if the measured text width for this code point is not the same as that expected by wcwidth().
                // This could happen for some fonts which are not truly monospace, or for more exotic characters such as
                // smileys which android font renders as wide.
                // If this is detected, we draw this code point scaled to match what wcwidth() expects.
                final float measuredCodePointWidth = measureCodePointWidth(line, currentCharIndex, charsForCodePoint, codePoint, nowNanos);
                final boolean fontWidthMismatch = Math.abs(measuredCodePointWidth / mFontWidth - codePointWcWidth) > 0.01;

                if (style != lastRunStyle || insideCursor != lastRunInsideCursor || insideSelection != lastRunInsideSelection || fontWidthMismatch || lastRunFontWidthMismatch) {
                    if (column == 0) {
                        // Skip first column as there is nothing to draw, just record the current style.
                    } else {
                        final int columnWidthSinceLastRun = column - lastRunStartColumn;
                        final int charsSinceLastRun = currentCharIndex - lastRunStartIndex;
                        int cursorColor = lastRunInsideCursor ? mEmulator.mColors.mCurrentColors[TextStyle.COLOR_INDEX_CURSOR] : 0;
                        boolean invertCursorTextColor = false;
                        if (lastRunInsideCursor && cursorShape == TerminalEmulator.TERMINAL_CURSOR_STYLE_BLOCK) {
                            invertCursorTextColor = true;
                        }
                        drawTextRun(canvas, line, palette, heightOffset, lastRunStartColumn, columnWidthSinceLastRun,
                            lastRunStartIndex, charsSinceLastRun, measuredWidthForRun,
                            cursorColor, cursorShape, lastRunStyle, reverseVideo || invertCursorTextColor,
                            lastRunInsideSelection ? selectionColor : 0);
                    }
                    measuredWidthForRun = 0.f;
                    lastRunStyle = style;
                    lastRunInsideCursor = insideCursor;
                    lastRunInsideSelection = insideSelection;
                    lastRunStartColumn = column;
                    lastRunStartIndex = currentCharIndex;
                    lastRunFontWidthMismatch = fontWidthMismatch;
                }
                measuredWidthForRun += measuredCodePointWidth;
                column += codePointWcWidth;
                if (fastPathRow) {
                    currentCharIndex = column;
                } else {
                    // Cached column starts skip trailing combining marks so they stay part of this cell's run.
                    currentCharIndex = lineObject.findStartOfColumn(column);
                }
            }

            final int columnWidthSinceLastRun = columns - lastRunStartColumn;
            final int charsSinceLastRun = currentCharIndex - lastRunStartIndex;
            int cursorColor = lastRunInsideCursor ? mEmulator.mColors.mCurrentColors[TextStyle.COLOR_INDEX_CURSOR] : 0;
            boolean invertCursorTextColor = false;
            if (lastRunInsideCursor && cursorShape == TerminalEmulator.TERMINAL_CURSOR_STYLE_BLOCK) {
                invertCursorTextColor = true;
            }
            drawTextRun(canvas, line, palette, heightOffset, lastRunStartColumn, columnWidthSinceLastRun, lastRunStartIndex, charsSinceLastRun,
                measuredWidthForRun, cursorColor, cursorShape, lastRunStyle, reverseVideo || invertCursorTextColor,
                lastRunInsideSelection ? selectionColor : 0);
        }
    }

    private float measureCodePointWidth(char[] line, int charIndex, int charsForCodePoint, int codePoint, long nowNanos) {
        if (codePoint >= 0 && codePoint < asciiMeasures.length) {
            return asciiMeasures[codePoint];
        }

        final int slot = findGlyphWidthSlot(codePoint);
        if (slot >= 0 && isGlyphWidthCacheFresh(mGlyphWidthCacheTimestamps[slot], nowNanos)) {
            touchGlyphWidthSlot(slot);
            return mGlyphWidthCacheValues[slot];
        }

        // Widths are cached for base font metrics, independent of per-run styling.
        mTextPaint.setFakeBoldText(false);
        mTextPaint.setTextSkewX(0.f);
        final float width = mTextPaint.measureText(line, charIndex, charsForCodePoint);
        if (slot >= 0) {
            mGlyphWidthCacheValues[slot] = width;
            mGlyphWidthCacheTimestamps[slot] = nowNanos;
            touchGlyphWidthSlot(slot);
        } else {
            putGlyphWidth(codePoint, width, nowNanos);
        }
        return width;
    }

    private static boolean isGlyphWidthCacheFresh(long timestampNanos, long nowNanos) {
        final long ageNanos = nowNanos - timestampNanos;
        return ageNanos >= 0 && ageNanos < GLYPH_WIDTH_CACHE_TTL_NANOS;
    }

    private int findGlyphWidthSlot(int codePoint) {
        int slot = glyphWidthCacheIndex(codePoint);
        for (int probe = 0; probe < GLYPH_WIDTH_CACHE_TABLE_SIZE; probe++) {
            final int key = mGlyphWidthCacheKeys[slot];
            if (key == codePoint) {
                return slot;
            }
            if (key == 0) {
                return -1;
            }
            slot = (slot + 1) & GLYPH_WIDTH_CACHE_TABLE_MASK;
        }
        return -1;
    }

    private static int glyphWidthCacheIndex(int codePoint) {
        return (codePoint * 0x9E3779B9) & GLYPH_WIDTH_CACHE_TABLE_MASK;
    }

    private void putGlyphWidth(int codePoint, float width, long nowNanos) {
        if (mGlyphWidthCacheSize >= GLYPH_WIDTH_CACHE_MAX_SIZE) {
            evictLeastRecentlyUsedGlyphWidth();
        }
        int slot = glyphWidthCacheIndex(codePoint);
        while (mGlyphWidthCacheKeys[slot] != 0) {
            slot = (slot + 1) & GLYPH_WIDTH_CACHE_TABLE_MASK;
        }
        mGlyphWidthCacheKeys[slot] = codePoint;
        mGlyphWidthCacheValues[slot] = width;
        mGlyphWidthCacheTimestamps[slot] = nowNanos;
        mGlyphWidthCachePrev[slot] = -1;
        mGlyphWidthCacheNext[slot] = mGlyphWidthCacheHead;
        if (mGlyphWidthCacheHead != -1) {
            mGlyphWidthCachePrev[mGlyphWidthCacheHead] = slot;
        } else {
            mGlyphWidthCacheTail = slot;
        }
        mGlyphWidthCacheHead = slot;
        mGlyphWidthCacheSize++;
    }

    private void touchGlyphWidthSlot(int slot) {
        if (slot == mGlyphWidthCacheHead) {
            return;
        }
        final int prev = mGlyphWidthCachePrev[slot];
        final int next = mGlyphWidthCacheNext[slot];
        if (prev != -1) {
            mGlyphWidthCacheNext[prev] = next;
        } else {
            mGlyphWidthCacheHead = next;
        }
        if (next != -1) {
            mGlyphWidthCachePrev[next] = prev;
        } else {
            mGlyphWidthCacheTail = prev;
        }
        mGlyphWidthCachePrev[slot] = -1;
        mGlyphWidthCacheNext[slot] = mGlyphWidthCacheHead;
        if (mGlyphWidthCacheHead != -1) {
            mGlyphWidthCachePrev[mGlyphWidthCacheHead] = slot;
        } else {
            mGlyphWidthCacheTail = slot;
        }
        mGlyphWidthCacheHead = slot;
    }

    private void evictLeastRecentlyUsedGlyphWidth() {
        if (mGlyphWidthCacheTail >= 0) {
            removeGlyphWidthSlot(mGlyphWidthCacheTail);
            mGlyphWidthCacheSize--;
        }
    }

    private void removeGlyphWidthSlot(int slot) {
        final int lruPrev = mGlyphWidthCachePrev[slot];
        final int lruNext = mGlyphWidthCacheNext[slot];
        if (lruPrev != -1) {
            mGlyphWidthCacheNext[lruPrev] = lruNext;
        } else {
            mGlyphWidthCacheHead = lruNext;
        }
        if (lruNext != -1) {
            mGlyphWidthCachePrev[lruNext] = lruPrev;
        } else {
            mGlyphWidthCacheTail = lruPrev;
        }
        mGlyphWidthCachePrev[slot] = -1;
        mGlyphWidthCacheNext[slot] = -1;

        int hole = slot;
        int next = (hole + 1) & GLYPH_WIDTH_CACHE_TABLE_MASK;
        while (mGlyphWidthCacheKeys[next] != 0) {
            final int key = mGlyphWidthCacheKeys[next];
            final int home = glyphWidthCacheIndex(key);
            // Only shift an entry into the hole when the hole lies on its probe path.
            if (((hole - home) & GLYPH_WIDTH_CACHE_TABLE_MASK) < ((next - home) & GLYPH_WIDTH_CACHE_TABLE_MASK)) {
                mGlyphWidthCacheKeys[hole] = key;
                mGlyphWidthCacheValues[hole] = mGlyphWidthCacheValues[next];
                mGlyphWidthCacheTimestamps[hole] = mGlyphWidthCacheTimestamps[next];
                final int movedPrev = mGlyphWidthCachePrev[next];
                final int movedNext = mGlyphWidthCacheNext[next];
                mGlyphWidthCachePrev[hole] = movedPrev;
                mGlyphWidthCacheNext[hole] = movedNext;
                if (movedPrev != -1) {
                    mGlyphWidthCacheNext[movedPrev] = hole;
                } else {
                    mGlyphWidthCacheHead = hole;
                }
                if (movedNext != -1) {
                    mGlyphWidthCachePrev[movedNext] = hole;
                } else {
                    mGlyphWidthCacheTail = hole;
                }
                hole = next;
            }
            next = (next + 1) & GLYPH_WIDTH_CACHE_TABLE_MASK;
        }
        mGlyphWidthCacheKeys[hole] = 0;
        mGlyphWidthCachePrev[hole] = -1;
        mGlyphWidthCacheNext[hole] = -1;
    }

    /** Drop all cached non-ASCII code point widths. */
    public void clearGlyphWidthCache() {
        for (int slot = 0; slot < GLYPH_WIDTH_CACHE_TABLE_SIZE; slot++) {
            mGlyphWidthCacheKeys[slot] = 0;
        }
        mGlyphWidthCacheSize = 0;
        mGlyphWidthCacheHead = -1;
        mGlyphWidthCacheTail = -1;
    }

    private void drawTextRun(Canvas canvas, char[] text, int[] palette, float y, int startColumn, int runWidthColumns,
                             int startCharIndex, int runWidthChars, float mes, int cursor, int cursorStyle,
                             long textStyle, boolean reverseVideo, int selectionColor) {
        int foreColor = TextStyle.decodeForeColor(textStyle);
        final int effect = TextStyle.decodeEffect(textStyle);
        int backColor = TextStyle.decodeBackColor(textStyle);
        final boolean bold = (effect & (TextStyle.CHARACTER_ATTRIBUTE_BOLD | TextStyle.CHARACTER_ATTRIBUTE_BLINK)) != 0;
        final boolean underline = (effect & TextStyle.CHARACTER_ATTRIBUTE_UNDERLINE) != 0;
        final boolean italic = (effect & TextStyle.CHARACTER_ATTRIBUTE_ITALIC) != 0;
        final boolean strikeThrough = (effect & TextStyle.CHARACTER_ATTRIBUTE_STRIKETHROUGH) != 0;
        final boolean dim = (effect & TextStyle.CHARACTER_ATTRIBUTE_DIM) != 0;

        if ((foreColor & 0xff000000) != 0xff000000) {
            // Let bold have bright colors if applicable (one of the first 8):
            if (bold && foreColor >= 0 && foreColor < 8) foreColor += 8;
            foreColor = palette[foreColor];
        }

        if ((backColor & 0xff000000) != 0xff000000) {
            backColor = palette[backColor];
        }

        // Reverse video here if _one and only one_ of the reverse flags are set:
        final boolean reverseVideoHere = reverseVideo ^ (effect & (TextStyle.CHARACTER_ATTRIBUTE_INVERSE)) != 0;
        if (reverseVideoHere) {
            int tmp = foreColor;
            foreColor = backColor;
            backColor = tmp;
        }

        float left = startColumn * mFontWidth;
        float right = left + runWidthColumns * mFontWidth;

        mes = mes / mFontWidth;
        boolean savedMatrix = false;
        if (Math.abs(mes - runWidthColumns) > 0.01) {
            canvas.save();
            canvas.scale(runWidthColumns / mes, 1.f);
            left *= mes / runWidthColumns;
            right *= mes / runWidthColumns;
            savedMatrix = true;
        }

        if (selectionColor != 0) {
            mTextPaint.setColor(selectionColor);
            canvas.drawRect(left, y - mFontLineSpacingAndAscent + mFontAscent, right, y, mTextPaint);
        } else if (backColor != palette[TextStyle.COLOR_INDEX_BACKGROUND]) {
            // Only draw non-default background.
            mTextPaint.setColor(backColor);
            canvas.drawRect(left, y - mFontLineSpacingAndAscent + mFontAscent, right, y, mTextPaint);
        }

        if (cursor != 0) {
            mTextPaint.setColor(cursor);
            float cursorHeight = mFontLineSpacingAndAscent - mFontAscent;
            if (cursorStyle == TerminalEmulator.TERMINAL_CURSOR_STYLE_UNDERLINE) cursorHeight /= 4.;
            else if (cursorStyle == TerminalEmulator.TERMINAL_CURSOR_STYLE_BAR) right -= ((right - left) * 3) / 4.;
            canvas.drawRect(left, y - cursorHeight, right, y, mTextPaint);
        }

        if ((effect & TextStyle.CHARACTER_ATTRIBUTE_INVISIBLE) == 0) {
            if (dim) {
                int red = (0xFF & (foreColor >> 16));
                int green = (0xFF & (foreColor >> 8));
                int blue = (0xFF & foreColor);
                // Dim color handling used by libvte which in turn took it from xterm
                // (https://bug735245.bugzilla-attachments.gnome.org/attachment.cgi?id=284267):
                red = red * 2 / 3;
                green = green * 2 / 3;
                blue = blue * 2 / 3;
                foreColor = 0xFF000000 + (red << 16) + (green << 8) + blue;
            }

            mTextPaint.setFakeBoldText(bold);
            mTextPaint.setUnderlineText(underline);
            mTextPaint.setTextSkewX(italic ? -0.35f : 0.f);
            mTextPaint.setStrikeThruText(strikeThrough);
            mTextPaint.setColor(foreColor);

            // The text alignment is the default Paint.Align.LEFT.
            canvas.drawText(text, startCharIndex, runWidthChars, left, y - mFontLineSpacingAndAscent, mTextPaint);
        }

        if (savedMatrix) canvas.restore();
    }

    public float getFontWidth() {
        return mFontWidth;
    }

    public int getFontLineSpacing() {
        return mFontLineSpacing;
    }
}
