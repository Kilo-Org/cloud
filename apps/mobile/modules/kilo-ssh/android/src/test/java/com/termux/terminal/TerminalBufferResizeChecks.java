package com.termux.terminal;

/**
 * Self-contained behavior and allocation work-count checks for {@link TerminalBuffer} column-changing resizes.
 * Run through {@code node --test apps/mobile/modules/kilo-ssh/terminal-buffer.test.mjs}.
 */
public final class TerminalBufferResizeChecks {

    private static final int WIDE = 0x4E00;
    private static final int COMBINING = 0x0301;

    private static final long CURRENT_STYLE = TextStyle.encode(3, 4, TextStyle.CHARACTER_ATTRIBUTE_BOLD);
    private static final long STYLE_1 = TextStyle.encode(1, 2, 0);
    private static final long STYLE_2 = TextStyle.encode(2, 3, TextStyle.CHARACTER_ATTRIBUTE_ITALIC);
    private static final long STYLE_3 = TextStyle.encode(3, 4, TextStyle.CHARACTER_ATTRIBUTE_UNDERLINE);
    private static final long STYLE_4 = TextStyle.encode(4, 5, TextStyle.CHARACTER_ATTRIBUTE_BLINK);
    private static final long STYLE_5 = TextStyle.encode(5, 6, TextStyle.CHARACTER_ATTRIBUTE_INVERSE);

    private static int checks;

    public static void main(String[] args) {
        narrowAndWideResizePreserveTextStylesWideCharsAndCursor();
        ringBufferHistoryWrapsEvictsAndResizesSparsely();
        alternateScreenResizeKeepsFullScreenWithoutTranscript();
        rowOnlyResizeKeepsExistingBehavior();
        sparseResizeBehavior();
        sparseResizeAllocationWorkCount();
        System.out.println("TerminalBuffer resize checks passed: " + checks);
    }

    private static void check(boolean condition, String message) {
        if (!condition) throw new AssertionError(message);
        checks++;
    }

    private static void checkEquals(Object expected, Object actual, String message) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(message + ": expected <" + expected + "> but was <" + actual + ">");
        }
        checks++;
    }

    private static void setRowText(TerminalBuffer buffer, int externalRow, String text, long style) {
        for (int column = 0; column < text.length(); column++) {
            buffer.setChar(column, externalRow, text.charAt(column), style);
        }
    }

    private static String rowText(TerminalBuffer buffer, int externalRow) {
        return buffer.getSelectedText(0, externalRow, buffer.mColumns, externalRow).trim();
    }

    private static int countNonNullRows(TerminalBuffer buffer) {
        int count = 0;
        for (TerminalRow row : buffer.mLines) {
            if (row != null) count++;
        }
        return count;
    }

    private static void checkActiveRowsNonNull(TerminalBuffer buffer, String context) {
        for (int externalRow = -buffer.getActiveTranscriptRows(); externalRow < buffer.mScreenRows; externalRow++) {
            int internalRow = buffer.externalToInternalRow(externalRow);
            check(buffer.mLines[internalRow] != null, context + ": active row " + externalRow + " must be non-null");
        }
    }

    private static void checkSparseCapacity(TerminalBuffer buffer, int expectedNonNullRows, String context) {
        int nonNullRows = countNonNullRows(buffer);
        checkEquals(expectedNonNullRows, nonNullRows, context + ": retained non-null rows");
        checkEquals(buffer.getActiveRows(), nonNullRows, context + ": active rows match retained rows");
    }

    private static void sparseResizeBehavior() {
        TerminalBuffer buffer = new TerminalBuffer(12, 4096, 4);
        int[] cursor = {5, 2};

        buffer.resize(20, 4, 4096, cursor, CURRENT_STYLE, false);

        checkActiveRowsNonNull(buffer, "sparse resize");
        for (int i = 0; i < 4; i++) check(buffer.mLines[i] != null, "visible screen row allocated: " + i);
        // Rows untouched by reflow keep the resize style, while the cursor row keeps its old blank style.
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(0, 0), "untouched blank row keeps currentStyle");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(3, 19), "untouched bottom row keeps currentStyle");
        checkEquals(TextStyle.NORMAL, buffer.getStyleAt(2, 0), "reflowed blank cells keep their old style");

        // Whether selection and effects find non-null storage after the sparse resize.
        buffer.scrollDownOneLine(0, 4, CURRENT_STYLE);
        checkActiveRowsNonNull(buffer, "scroll after sparse resize");
        buffer.setChar(0, 3, 's', STYLE_1);
        buffer.setChar(1, 3, 'p', STYLE_1);
        buffer.scrollDownOneLine(0, 4, CURRENT_STYLE);
        checkActiveRowsNonNull(buffer, "second scroll after sparse resize");
        buffer.setChar(0, 0, 'n', STYLE_2);
        checkEquals("n", buffer.getSelectedText(0, 0, 1, 0), "selection after sparse resize");
        buffer.setOrClearEffect(
            TextStyle.CHARACTER_ATTRIBUTE_UNDERLINE,
            true,
            false,
            true,
            0,
            20,
            -buffer.getActiveTranscriptRows(),
            0,
            buffer.mScreenRows,
            20
        );
    }

    private static void sparseResizeAllocationWorkCount() {
        TerminalBuffer buffer = new TerminalBuffer(12, 4096, 4);
        int[] cursor = {5, 2};

        buffer.resize(20, 4, 4096, cursor, CURRENT_STYLE, false);

        checkActiveRowsNonNull(buffer, "sparse work count");
        checkEquals(4, countNonNullRows(buffer), "sparse resize retained row count");
        checkEquals(buffer.getActiveRows(), countNonNullRows(buffer), "retained rows track active rows");
        for (int i = 0; i < 4; i++) check(buffer.mLines[i] != null, "visible screen row allocated: " + i);
        for (int i = 4; i < 4096; i++) check(buffer.mLines[i] == null, "unused slot stays null: " + i);
    }

    private static void narrowAndWideResizePreserveTextStylesWideCharsAndCursor() {
        TerminalBuffer buffer = new TerminalBuffer(10, 16, 4);
        for (int column = 0; column < 8; column++) {
            buffer.setChar(column, 0, 'a' + column, STYLE_1);
        }
        buffer.setChar(0, 2, WIDE, STYLE_2);
        buffer.setChar(2, 2, 'A', STYLE_3);
        buffer.setChar(2, 2, COMBINING, STYLE_3);
        buffer.setChar(3, 2, 'B', STYLE_4);
        buffer.setChar(0, 3, 'x', STYLE_5);
        int[] cursor = {1, 3};

        buffer.resize(5, 4, 16, cursor, CURRENT_STYLE, false);

        checkEquals(1, buffer.getActiveTranscriptRows(), "narrow resize wraps one line into history");
        checkEquals(1, cursor[0], "narrow resize cursor column");
        checkEquals(3, cursor[1], "narrow resize cursor row");
        checkActiveRowsNonNull(buffer, "narrow resize");
        checkEquals("abcde", rowText(buffer, -1), "wrapped transcript row text");
        check(buffer.getLineWrap(-1), "wrapped transcript row keeps line wrap");
        checkEquals("fgh", rowText(buffer, 0), "continued screen row text");
        checkEquals("", rowText(buffer, 1), "blank row preserved");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(1, 4), "untouched blank row keeps currentStyle");
        checkEquals((char) WIDE + "A" + (char) COMBINING + "B", rowText(buffer, 2), "wide and combining characters preserved");
        checkEquals(STYLE_2, buffer.getStyleAt(2, 0), "wide lead style preserved");
        checkEquals(STYLE_3, buffer.getStyleAt(2, 2), "combining cell style preserved");
        checkEquals(STYLE_4, buffer.getStyleAt(2, 3), "following cell style preserved");
        checkEquals("x", rowText(buffer, 3), "cursor row text");
        checkEquals(STYLE_5, buffer.getStyleAt(3, 0), "cursor row style preserved");
        checkEquals("fgh", buffer.getSelectedText(0, 0, 5, 0), "selection after narrow resize");

        int[] widenCursor = {1, 3};
        buffer.resize(12, 4, 16, widenCursor, CURRENT_STYLE, false);

        checkEquals(0, buffer.getActiveTranscriptRows(), "wide resize consumes wrapped history");
        checkEquals(1, widenCursor[0], "wide resize cursor column");
        checkEquals(3, widenCursor[1], "wide resize cursor row");
        checkActiveRowsNonNull(buffer, "wide resize");
        checkEquals("abcdefgh", rowText(buffer, 0), "widened line joins wrapped rows");
        checkEquals("", rowText(buffer, 1), "blank row preserved on widen");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(1, 11), "untouched blank row keeps currentStyle on widen");
        checkEquals((char) WIDE + "A" + (char) COMBINING + "B", rowText(buffer, 2), "wide and combining characters preserved on widen");
        checkEquals(STYLE_2, buffer.getStyleAt(2, 0), "wide lead style preserved on widen");
        checkEquals(STYLE_3, buffer.getStyleAt(2, 2), "combining cell style preserved on widen");
        checkEquals(STYLE_4, buffer.getStyleAt(2, 3), "following cell style preserved on widen");
        checkEquals("x", rowText(buffer, 3), "cursor row text on widen");
        checkEquals(STYLE_5, buffer.getStyleAt(3, 0), "cursor row style preserved on widen");
        checkEquals(STYLE_1, buffer.getStyleAt(0, 7), "wrapped row styles survive widen");
        checkEquals("abcdefgh", buffer.getSelectedText(0, 0, 8, 0), "selection after wide resize");
    }

    private static void ringBufferHistoryWrapsEvictsAndResizesSparsely() {
        TerminalBuffer buffer = new TerminalBuffer(6, 5, 3);
        setRowText(buffer, 0, "L1", STYLE_1);
        setRowText(buffer, 1, "L2", STYLE_2);
        setRowText(buffer, 2, "L3", STYLE_3);
        buffer.scrollDownOneLine(0, 3, CURRENT_STYLE);
        setRowText(buffer, 2, "L4", STYLE_4);
        buffer.scrollDownOneLine(0, 3, CURRENT_STYLE);
        setRowText(buffer, 2, "L5", STYLE_5);
        buffer.scrollDownOneLine(0, 3, CURRENT_STYLE);

        checkEquals(2, buffer.getActiveTranscriptRows(), "history fills its capacity");
        checkSparseCapacity(buffer, 5, "full ring buffer");
        checkEquals("L2", rowText(buffer, -2), "oldest retained transcript row");
        checkEquals("L3", rowText(buffer, -1), "newer transcript row");
        checkEquals("L4", rowText(buffer, 0), "top screen row after wrap");
        checkEquals("L5", rowText(buffer, 1), "middle screen row after wrap");
        checkEquals("", rowText(buffer, 2), "bottom screen row after wrap");

        int[] cursor = {1, 1};
        buffer.resize(4, 3, 12, cursor, CURRENT_STYLE, false);

        checkEquals(2, buffer.getActiveTranscriptRows(), "resize preserves populated transcript");
        checkEquals(1, cursor[0], "history resize cursor column");
        checkEquals(1, cursor[1], "history resize cursor row");
        checkActiveRowsNonNull(buffer, "resize populated history into larger sparse buffer");
        checkEquals("L2", rowText(buffer, -2), "transcript order oldest retained");
        checkEquals("L3", rowText(buffer, -1), "transcript order next");
        checkEquals("L4", rowText(buffer, 0), "screen row 0 after history resize");
        checkEquals("L5", rowText(buffer, 1), "screen row 1 after history resize");
        checkEquals("", rowText(buffer, 2), "blank bottom screen row after history resize");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(2, 3), "scrolled blank row keeps currentStyle");
        checkEquals(STYLE_2, buffer.getStyleAt(-2, 0), "oldest transcript style preserved");
        checkEquals(STYLE_3, buffer.getStyleAt(-1, 0), "newer transcript style preserved");
        checkEquals(STYLE_4, buffer.getStyleAt(0, 0), "screen style preserved");
        checkEquals(STYLE_5, buffer.getStyleAt(1, 0), "second screen style preserved");
        checkEquals("L5", buffer.getSelectedText(0, 1, 4, 1), "selection after history resize");

        // Further scrolling must allocate the next scrollback row and stay safe for selection.
        buffer.scrollDownOneLine(0, 3, CURRENT_STYLE);
        checkEquals(3, buffer.getActiveTranscriptRows(), "scroll after resize grows transcript");
        checkActiveRowsNonNull(buffer, "scroll after populated resize");
        buffer.setChar(0, 2, 'Z', STYLE_5);
        checkEquals("Z", buffer.getSelectedText(0, 2, 1, 2), "selection on newly allocated scroll row");
    }

    private static void alternateScreenResizeKeepsFullScreenWithoutTranscript() {
        TerminalBuffer buffer = new TerminalBuffer(10, 4, 4);
        setRowText(buffer, 0, "abcdefgh", STYLE_1);
        setRowText(buffer, 1, "ij", STYLE_2);
        int[] cursor = {2, 1};

        buffer.resize(4, 4, 4, cursor, CURRENT_STYLE, true);

        checkEquals(0, buffer.getActiveTranscriptRows(), "alternate screen has no transcript");
        checkEquals(2, cursor[0], "alternate screen cursor column");
        checkEquals(2, cursor[1], "alternate screen cursor row");
        checkActiveRowsNonNull(buffer, "alternate screen resize");
        checkEquals("abcd", rowText(buffer, 0), "alternate screen wrapped first row");
        check(buffer.getLineWrap(0), "alternate screen wrapped row flag");
        checkEquals("efgh", rowText(buffer, 1), "alternate screen wrapped second row");
        checkEquals("ij", rowText(buffer, 2), "alternate screen cursor row text");
        checkEquals("", rowText(buffer, 3), "alternate screen blank row preserved");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(3, 3), "alternate screen blank row keeps currentStyle");
        checkEquals(STYLE_1, buffer.getStyleAt(1, 3), "alternate screen wrapped row style preserved");
        checkEquals(STYLE_2, buffer.getStyleAt(2, 1), "alternate screen cursor row style preserved");
        checkEquals("abcd", buffer.getSelectedText(0, 0, 4, 0), "alternate screen selection after resize");
    }

    private static void rowOnlyResizeKeepsExistingBehavior() {
        TerminalBuffer buffer = new TerminalBuffer(8, 12, 4);
        setRowText(buffer, 0, "abc", STYLE_1);
        setRowText(buffer, 1, "def", STYLE_2);
        int[] cursor = {2, 1};

        buffer.resize(8, 6, 12, cursor, CURRENT_STYLE, false);

        checkEquals(0, buffer.getActiveTranscriptRows(), "row-only expand keeps transcript empty");
        checkEquals(2, cursor[0], "row-only expand cursor column");
        checkEquals(1, cursor[1], "row-only expand cursor row");
        checkSparseCapacity(buffer, 6, "row-only expand");
        checkEquals("abc", rowText(buffer, 0), "row-only expand row 0 text");
        checkEquals("def", rowText(buffer, 1), "row-only expand row 1 text");
        checkEquals(STYLE_1, buffer.getStyleAt(0, 0), "row-only expand row 0 style");
        checkEquals(STYLE_2, buffer.getStyleAt(1, 1), "row-only expand row 1 style");
        checkEquals(CURRENT_STYLE, buffer.getStyleAt(4, 7), "row-only expand revealed blank keeps currentStyle");
        for (int i = 6; i < 12; i++) check(buffer.mLines[i] == null, "row-only expand leaves unused slot null: " + i);

        int[] shrinkCursor = {2, 1};
        buffer.resize(8, 4, 12, shrinkCursor, CURRENT_STYLE, false);

        checkEquals(4, buffer.mScreenRows, "row-only shrink updates screen rows");
        checkEquals(0, buffer.getActiveTranscriptRows(), "row-only shrink keeps transcript empty");
        checkEquals(2, shrinkCursor[0], "row-only shrink cursor column");
        checkEquals(1, shrinkCursor[1], "row-only shrink cursor row");
        checkEquals("abc", rowText(buffer, 0), "row-only shrink row 0 text");
        checkEquals("def", rowText(buffer, 1), "row-only shrink row 1 text");
        checkEquals(6, countNonNullRows(buffer), "row-only shrink allocates no extra rows");
    }
}
