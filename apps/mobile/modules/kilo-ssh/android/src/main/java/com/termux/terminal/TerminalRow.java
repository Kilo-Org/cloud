package com.termux.terminal;

import java.util.Arrays;

/**
 * A row in a terminal, composed of a fixed number of cells.
 * <p>
 * The text in the row is stored in a char[] array, {@link #mText}, for quick access during rendering.
 */
public final class TerminalRow {

    private static final float SPARE_CAPACITY_FACTOR = 1.5f;
    private static final int ASCII_PRINTABLE_FIRST = 0x20;
    private static final int ASCII_PRINTABLE_LAST = 0x7E;
    /** Maximum combining code points retained on a single cell. */
    static final int MAX_COMBINING_CODE_POINTS_PER_CELL = 16;

    /** The number of columns in this terminal row. */
    private final int mColumns;
    /** The text filling this terminal row. */
    public char[] mText;
    /** The number of java char:s used in {@link #mText}. */
    private int mSpaceUsed;
    /** If this row has been line wrapped due to text output at the end of line. */
    boolean mLineWrap;
    /** The style bits of each cell in the row. See {@link TextStyle}. */
    final long[] mStyle;
    /** If this row might contain chars with width != 1, used for deactivating fast path */
    boolean mHasNonOneWidthOrSurrogateChars;
    /**
     * Lazily allocated per-column cell width: 2 for a wide character lead, 0 for its continuation, 1 otherwise.
     * Null while the row contains only single-char width-1 cells.
     */
    int[] mCellWidth;
    /**
     * Lazily allocated char offset of the cell starting at each column. Continuation columns of a wide character
     * share the lead cell's start index.
     */
    int[] mColumnStart;

    /** Construct a blank row (containing only whitespace, ' ') with a specified style. */
    public TerminalRow(int columns, long style) {
        mColumns = columns;
        mText = new char[(int) (SPARE_CAPACITY_FACTOR * columns)];
        mStyle = new long[columns];
        clear(style);
    }

    /** NOTE: The sourceX2 is exclusive. */
    public void copyInterval(TerminalRow line, int sourceX1, int sourceX2, int destinationX) {
        if (!mHasNonOneWidthOrSurrogateChars && !line.mHasNonOneWidthOrSurrogateChars) {
            int length = sourceX2 - sourceX1;
            System.arraycopy(line.mText, sourceX1, mText, destinationX, length);
            System.arraycopy(line.mStyle, sourceX1, mStyle, destinationX, length);
            return;
        }
        mHasNonOneWidthOrSurrogateChars |= line.mHasNonOneWidthOrSurrogateChars;
        if (mHasNonOneWidthOrSurrogateChars) ensureMetadata();
        final int x1 = line.findStartOfColumn(sourceX1);
        final int x2 = line.findStartOfColumn(sourceX2);
        boolean startingFromSecondHalfOfWideChar = (sourceX1 > 0 && line.wideDisplayCharacterStartingAt(sourceX1 - 1));
        final boolean sameRow = (this == line);
        final char[] sourceChars = sameRow ? Arrays.copyOfRange(line.mText, x1, x2) : line.mText;
        final int sourceBase = sameRow ? x1 : 0;
        int latestNonCombiningWidth = 0;
        for (int i = x1; i < x2; i++) {
            char sourceChar = sourceChars[i - sourceBase];
            int codePoint = Character.isHighSurrogate(sourceChar) ? Character.toCodePoint(sourceChar, sourceChars[++i - sourceBase]) : sourceChar;
            if (startingFromSecondHalfOfWideChar) {
                // Just treat copying second half of wide char as copying whitespace.
                codePoint = ' ';
                startingFromSecondHalfOfWideChar = false;
            }
            int w = WcWidth.width(codePoint);
            if (w > 0) {
                destinationX += latestNonCombiningWidth;
                sourceX1 += latestNonCombiningWidth;
                latestNonCombiningWidth = w;
            }
            setChar(destinationX, codePoint, line.getStyle(sourceX1));
        }
    }

    public int getSpaceUsed() {
        return mSpaceUsed;
    }

    /** True when this row contains wide, combining, or surrogate characters and uses cached metadata. */
    public boolean hasNonOneWidthOrSurrogateChars() {
        return mHasNonOneWidthOrSurrogateChars;
    }

    /** Note that the column may end of second half of wide character. */
    public int findStartOfColumn(int column) {
        if (column == mColumns) return getSpaceUsed();
        if (!mHasNonOneWidthOrSurrogateChars) return column;
        ensureMetadata();
        return mColumnStart[column];
    }

    /**
     * Width in terminal columns of the cell starting at the given column. Returns 1 in O(1) for rows on the
     * width-1 fast path, otherwise resolves the lazily cached metadata.
     */
    public int getCellWidth(int column) {
        if (!mHasNonOneWidthOrSurrogateChars) return 1;
        ensureMetadata();
        return mCellWidth[column];
    }

    private boolean wideDisplayCharacterStartingAt(int column) {
        if (column < 0 || column >= mColumns || !mHasNonOneWidthOrSurrogateChars) return false;
        ensureMetadata();
        return mCellWidth[column] == 2;
    }

    /**
     * Lazily builds per-column width and char-offset metadata for a row that contains wide, combining or surrogate
     * characters. Rows with only single-char width-1 cells never allocate these arrays.
     */
    private void ensureMetadata() {
        if (mCellWidth != null) return;

        int[] cellWidth = new int[mColumns];
        int[] columnStart = new int[mColumns];
        int charIndex = 0;
        int column = 0;
        while (column < mColumns && charIndex < mSpaceUsed) {
            int start = charIndex;
            char c = mText[charIndex++];
            int codePoint = c;
            if (Character.isHighSurrogate(c) && charIndex < mSpaceUsed) {
                codePoint = Character.toCodePoint(c, mText[charIndex++]);
            }
            int width = WcWidth.width(codePoint);
            if (width <= 0) {
                // Stray zero-width character before any cell; skip it.
                continue;
            }
            cellWidth[column] = width;
            columnStart[column] = start;
            if (width == 2 && column + 1 < mColumns) {
                cellWidth[column + 1] = 0;
                columnStart[column + 1] = start;
            }
            column += width;
            // Skip combining characters attached to this cell.
            while (charIndex < mSpaceUsed) {
                char next = mText[charIndex];
                int nextCodePoint = next;
                int nextCharCount = 1;
                if (Character.isHighSurrogate(next) && charIndex + 1 < mSpaceUsed) {
                    nextCodePoint = Character.toCodePoint(next, mText[charIndex + 1]);
                    nextCharCount = 2;
                }
                if (WcWidth.width(nextCodePoint) <= 0) {
                    charIndex += nextCharCount;
                } else {
                    break;
                }
            }
        }
        // Truncated rows may have fewer chars than columns; treat remaining columns as single-char cells.
        while (column < mColumns) {
            cellWidth[column] = 1;
            columnStart[column] = charIndex;
            column++;
        }
        mCellWidth = cellWidth;
        mColumnStart = columnStart;
    }

    public void clear(long style) {
        Arrays.fill(mText, 0, mColumns, ' ');
        Arrays.fill(mStyle, style);
        mSpaceUsed = mColumns;
        mHasNonOneWidthOrSurrogateChars = false;
        if (mCellWidth != null) Arrays.fill(mCellWidth, 1);
        if (mColumnStart != null) {
            for (int c = 0; c < mColumns; c++) mColumnStart[c] = c;
        }
    }

    // https://github.com/steven676/Android-Terminal-Emulator/commit/9a47042620bec87617f0b4f5d50568535668fe26
    public void setChar(int columnToSet, int codePoint, long style) {
        mStyle[columnToSet] = style;

        final int newCodePointDisplayWidth = isPrintableAscii(codePoint) ? 1 : WcWidth.width(codePoint);

        // Fast path when we don't have any chars with width != 1
        if (!mHasNonOneWidthOrSurrogateChars) {
            if (codePoint >= Character.MIN_SUPPLEMENTARY_CODE_POINT || newCodePointDisplayWidth != 1) {
                mHasNonOneWidthOrSurrogateChars = true;
                ensureMetadata();
            } else {
                mText[columnToSet] = (char) codePoint;
                return;
            }
        } else {
            ensureMetadata();
            // O(1) fast path for overwriting an existing single-char width-1 cell with a width-1 BMP character,
            // even when other columns hold wide, combining or surrogate characters.
            if (newCodePointDisplayWidth == 1
                    && codePoint < Character.MIN_SUPPLEMENTARY_CODE_POINT
                    && mCellWidth[columnToSet] == 1) {
                int startIndex = mColumnStart[columnToSet];
                int endIndex = (columnToSet + 1 < mColumns) ? mColumnStart[columnToSet + 1] : mSpaceUsed;
                if (endIndex - startIndex == 1) {
                    mText[startIndex] = (char) codePoint;
                    return;
                }
            }
        }

        final boolean newIsCombining = newCodePointDisplayWidth <= 0;

        boolean wasExtraColForWideChar = (columnToSet > 0) && wideDisplayCharacterStartingAt(columnToSet - 1);

        if (newIsCombining) {
            // When standing at second half of wide character and inserting combining:
            if (wasExtraColForWideChar) columnToSet--;
        } else {
            // Check if we are overwriting the second half of a wide character starting at the previous column:
            if (wasExtraColForWideChar) setChar(columnToSet - 1, ' ', style);
            // Check if we are overwriting the first half of a wide character starting at the next column:
            boolean overwritingWideCharInNextColumn = newCodePointDisplayWidth == 2 && wideDisplayCharacterStartingAt(columnToSet + 1);
            if (overwritingWideCharInNextColumn) setChar(columnToSet + 1, ' ', style);
        }

        char[] text = mText;
        final int oldStartOfColumnIndex = findStartOfColumn(columnToSet);
        final int oldCodePointDisplayWidth = mCellWidth[columnToSet];

        // Get the number of elements in the mText array this column uses now
        int oldCharactersUsedForColumn;
        if (columnToSet + oldCodePointDisplayWidth < mColumns) {
            oldCharactersUsedForColumn = findStartOfColumn(columnToSet + oldCodePointDisplayWidth) - oldStartOfColumnIndex;
        } else {
            // Last character.
            oldCharactersUsedForColumn = mSpaceUsed - oldStartOfColumnIndex;
        }

        // Find how many chars this column will need
        int newCharactersUsedForColumn = Character.charCount(codePoint);
        if (newIsCombining) {
            // Combining characters are added to the contents of the column instead of overwriting them, so that they
            // modify the existing contents.
            int existingCodePoints = Character.codePointCount(text, oldStartOfColumnIndex, oldCharactersUsedForColumn);
            if (existingCodePoints >= 1 + MAX_COMBINING_CODE_POINTS_PER_CELL) {
                return;
            }
            newCharactersUsedForColumn += oldCharactersUsedForColumn;
        }

        int oldNextColumnIndex = oldStartOfColumnIndex + oldCharactersUsedForColumn;
        int newNextColumnIndex = oldStartOfColumnIndex + newCharactersUsedForColumn;

        final int javaCharDifference = newCharactersUsedForColumn - oldCharactersUsedForColumn;
        if (javaCharDifference > 0) {
            // Shift the rest of the line right.
            int oldCharactersAfterColumn = mSpaceUsed - oldNextColumnIndex;
            if (mSpaceUsed + javaCharDifference > text.length) {
                // We need to grow the array
                char[] newText = new char[Math.max(text.length + mColumns, mSpaceUsed + javaCharDifference)];
                System.arraycopy(text, 0, newText, 0, oldStartOfColumnIndex + oldCharactersUsedForColumn);
                System.arraycopy(text, oldNextColumnIndex, newText, newNextColumnIndex, oldCharactersAfterColumn);
                mText = text = newText;
            } else {
                System.arraycopy(text, oldNextColumnIndex, text, newNextColumnIndex, oldCharactersAfterColumn);
            }
        } else if (javaCharDifference < 0) {
            // Shift the rest of the line left.
            System.arraycopy(text, oldNextColumnIndex, text, newNextColumnIndex, mSpaceUsed - oldNextColumnIndex);
        }
        mSpaceUsed += javaCharDifference;

        // Store char. A combining character is stored at the end of the existing contents so that it modifies them:
        //noinspection ResultOfMethodCallIgnored - since we already now how many java chars is used.
        Character.toChars(codePoint, text, oldStartOfColumnIndex + (newIsCombining ? oldCharactersUsedForColumn : 0));

        if (oldCodePointDisplayWidth == 2 && newCodePointDisplayWidth == 1) {
            // Replace second half of wide char with a space. Which mean that we actually add a ' ' java character.
            if (mSpaceUsed + 1 > text.length) {
                char[] newText = new char[text.length + mColumns];
                System.arraycopy(text, 0, newText, 0, newNextColumnIndex);
                System.arraycopy(text, newNextColumnIndex, newText, newNextColumnIndex + 1, mSpaceUsed - newNextColumnIndex);
                mText = text = newText;
            } else {
                System.arraycopy(text, newNextColumnIndex, text, newNextColumnIndex + 1, mSpaceUsed - newNextColumnIndex);
            }
            text[newNextColumnIndex] = ' ';

            ++mSpaceUsed;

            mCellWidth[columnToSet] = 1;
            mCellWidth[columnToSet + 1] = 1;
            mColumnStart[columnToSet + 1] = newNextColumnIndex;
            int startShift = javaCharDifference + 1;
            for (int c = columnToSet + 2; c < mColumns; c++) mColumnStart[c] += startShift;
        } else if (oldCodePointDisplayWidth == 1 && newCodePointDisplayWidth == 2) {
            if (columnToSet == mColumns - 1) {
                throw new IllegalArgumentException("Cannot put wide character in last column");
            } else if (columnToSet == mColumns - 2) {
                // Truncate the line to the second part of this wide char:
                mSpaceUsed = newNextColumnIndex;
                mCellWidth[columnToSet] = 2;
                mCellWidth[columnToSet + 1] = 0;
                mColumnStart[columnToSet + 1] = oldStartOfColumnIndex;
            } else {
                // Overwrite the contents of the next column, which mean we actually remove java characters. Due to the
                // check at the beginning of this method we know that we are not overwriting a wide char.
                int newNextNextColumnIndex = newNextColumnIndex + (Character.isHighSurrogate(mText[newNextColumnIndex]) ? 2 : 1);
                int nextLen = newNextNextColumnIndex - newNextColumnIndex;

                // Shift the array leftwards.
                System.arraycopy(text, newNextNextColumnIndex, text, newNextColumnIndex, mSpaceUsed - newNextNextColumnIndex);
                mSpaceUsed -= nextLen;

                mCellWidth[columnToSet] = 2;
                mCellWidth[columnToSet + 1] = 0;
                mColumnStart[columnToSet + 1] = oldStartOfColumnIndex;
                int startShift = javaCharDifference - nextLen;
                for (int c = columnToSet + 2; c < mColumns; c++) mColumnStart[c] += startShift;
            }
        } else {
            // Width unchanged (including combining marks, which only extend the cell's char span).
            int startShift = javaCharDifference;
            for (int c = columnToSet + oldCodePointDisplayWidth; c < mColumns; c++) {
                mColumnStart[c] += startShift;
            }
        }
    }

    private static boolean isPrintableAscii(int codePoint) {
        return codePoint >= ASCII_PRINTABLE_FIRST && codePoint <= ASCII_PRINTABLE_LAST;
    }

    boolean isBlank() {
        for (int charIndex = 0, charLen = getSpaceUsed(); charIndex < charLen; charIndex++)
            if (mText[charIndex] != ' ') return false;
        return true;
    }

    public final long getStyle(int column) {
        return mStyle[column];
    }

}
