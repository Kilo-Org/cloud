package com.termux.terminal;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TerminalBufferResizeTest {

    private static int allocatedRows(TerminalBuffer buffer) {
        int allocated = 0;
        for (TerminalRow row : buffer.mLines) {
            if (row != null) allocated++;
        }
        return allocated;
    }

    private static TerminalRow rowAt(TerminalBuffer buffer, int externalRow) {
        return buffer.mLines[buffer.externalToInternalRow(externalRow)];
    }

    private static String rowText(TerminalBuffer buffer, int externalRow) {
        TerminalRow row = rowAt(buffer, externalRow);
        StringBuilder builder = new StringBuilder();
        for (int column = 0; column < buffer.mColumns; column++) {
            int index = row.findStartOfColumn(column);
            builder.append((char) row.mText[index]);
        }
        return builder.toString();
    }

    private static long styleAt(TerminalBuffer buffer, int externalRow, int column) {
        return rowAt(buffer, externalRow).getStyle(column);
    }

    private static void assertActiveRowsAllocated(TerminalBuffer buffer) {
        assertEquals(buffer.getActiveRows(), allocatedRows(buffer));
        for (int row = -buffer.getActiveTranscriptRows(); row < buffer.mScreenRows; row++) {
            assertNotNull(rowAt(buffer, row));
        }
    }

    private static void writeText(TerminalBuffer buffer, int column, int row, String text, long style) {
        for (int index = 0; index < text.length(); index++) {
            buffer.setChar(column + index, row, text.charAt(index), style);
        }
    }

    @Test
    public void columnResizeMaterializesOnlyVisibleScreenRows() {
        TerminalBuffer buffer = new TerminalBuffer(8, 64, 3);
        writeText(buffer, 0, 0, "abc", 5L);
        int[] cursor = {3, 0};

        buffer.resize(10, 3, 64, cursor, 42L, false);

        assertArrayEquals(new int[]{3, 0}, cursor);
        assertEquals(3, buffer.getActiveRows());
        assertEquals(3, allocatedRows(buffer));
        assertTrue(allocatedRows(buffer) < buffer.mTotalRows);
        assertNull(buffer.mLines[3]);
        assertActiveRowsAllocated(buffer);
        for (int column = 0; column < 10; column++) {
            assertEquals(42L, styleAt(buffer, 1, column));
            assertEquals(42L, styleAt(buffer, 2, column));
        }
    }

    @Test
    public void columnResizeAllocationDoesNotDependOnUnusedScrollbackCapacity() {
        TerminalBuffer small = new TerminalBuffer(6, 32, 3);
        writeText(small, 0, 0, "a", 3L);
        int[] smallCursor = {1, 0};
        small.resize(7, 3, 32, smallCursor, 21L, false);

        TerminalBuffer large = new TerminalBuffer(6, 4096, 3);
        writeText(large, 0, 0, "a", 3L);
        int[] largeCursor = {1, 0};
        large.resize(7, 3, 4096, largeCursor, 21L, false);

        assertEquals(small.getActiveRows(), allocatedRows(small));
        assertEquals(large.getActiveRows(), allocatedRows(large));
        assertEquals(allocatedRows(small), allocatedRows(large));
        assertEquals(3, allocatedRows(small));
        assertTrue(allocatedRows(large) < 4096);
    }

    @Test
    public void columnResizePreservesWrappingStylesBlankLinesAndCursor() {
        TerminalBuffer buffer = new TerminalBuffer(8, 32, 5);
        writeText(buffer, 0, 0, "abcdefgh", 11L);
        buffer.setLineWrap(0);
        writeText(buffer, 0, 1, "ij", 22L);
        int[] cursor = {2, 4};

        buffer.resize(5, 5, 32, cursor, 99L, false);

        assertArrayEquals(new int[]{2, 4}, cursor);
        assertEquals("abcde\nfghij", buffer.getTranscriptText());
        assertActiveRowsAllocated(buffer);
        assertEquals("abcde", rowText(buffer, 0));
        assertTrue(rowAt(buffer, 0).mLineWrap);
        assertEquals("fghij", rowText(buffer, 1));
        assertTrue(!rowAt(buffer, 1).mLineWrap);
        for (int column = 0; column < 5; column++) {
            assertEquals(11L, styleAt(buffer, 0, column));
            assertEquals(column < 3 ? 11L : 22L, styleAt(buffer, 1, column));
            assertEquals(99L, styleAt(buffer, 2, column));
            assertEquals(99L, styleAt(buffer, 3, column));
        }
        assertEquals("abcde\nfghij\n\n\n", buffer.getSelectedText(0, 0, 4, 4));
    }

    @Test
    public void columnResizePreservesCircularTranscriptOrderingAndFullCapacity() {
        TerminalBuffer buffer = new TerminalBuffer(6, 12, 3);
        for (int line = 0; line < 20; line++) {
            writeText(buffer, 0, 2, String.format("%02d", line), 1L + (line % 3));
            buffer.scrollDownOneLine(0, 3, 3L);
        }
        int[] cursor = {0, 2};

        buffer.resize(4, 3, 12, cursor, 77L, false);

        assertEquals(12, buffer.getActiveRows());
        assertEquals(12, allocatedRows(buffer));
        assertEquals("09\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19", buffer.getTranscriptText());
        assertArrayEquals(new int[]{0, 2}, cursor);
        assertEquals("09  ", rowText(buffer, -9));
        assertEquals(1L, styleAt(buffer, -9, 0));
        assertEquals(77L, styleAt(buffer, -9, 2));

        writeText(buffer, 0, 2, "X", 44L);
        assertEquals("09\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX", buffer.getTranscriptText());
        buffer.scrollDownOneLine(0, 3, 6L);
        assertEquals(12, buffer.getActiveRows());
        assertEquals(12, allocatedRows(buffer));
        assertEquals("10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX", buffer.getTranscriptText());
        assertEquals(
            "10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX\n",
            buffer.getSelectedText(0, -buffer.getActiveTranscriptRows(), 3, 2)
        );

        buffer.clearTranscript();
        assertEquals(0, buffer.getActiveTranscriptRows());
        assertEquals(3, buffer.getActiveRows());
        assertEquals(3, allocatedRows(buffer));
        assertActiveRowsAllocated(buffer);
    }

    @Test
    public void columnResizePreservesAlternateScreenBehavior() {
        TerminalBuffer buffer = new TerminalBuffer(8, 16, 3);
        writeText(buffer, 0, 0, "A", 1L);
        buffer.scrollDownOneLine(0, 3, 1L);
        writeText(buffer, 0, 2, "B", 2L);
        int[] cursor = {3, 2};

        buffer.resize(5, 3, 3, cursor, 88L, true);

        assertEquals(0, buffer.getActiveTranscriptRows());
        assertEquals(3, buffer.getActiveRows());
        assertEquals(3, allocatedRows(buffer));
        assertEquals("B", buffer.getTranscriptText());
        assertArrayEquals(new int[]{3, 2}, cursor);
        assertActiveRowsAllocated(buffer);
    }

    @Test
    public void columnResizeSupportsSubsequentResizeScrollWriteAndClear() {
        TerminalBuffer buffer = new TerminalBuffer(8, 16, 3);
        writeText(buffer, 0, 0, "hello", 1L);
        int[] cursor = {0, 1};

        buffer.resize(6, 3, 16, cursor, 9L, false);
        assertEquals("hello", buffer.getTranscriptText());
        assertEquals("hello ", rowText(buffer, 0));
        assertEquals(9L, styleAt(buffer, 0, 5));
        assertActiveRowsAllocated(buffer);

        buffer.resize(6, 4, 16, cursor, 7L, false);
        assertEquals(0, buffer.mActiveTranscriptRows);
        assertEquals(4, buffer.getActiveRows());
        assertEquals(4, allocatedRows(buffer));
        for (int column = 0; column < 6; column++) assertEquals(7L, styleAt(buffer, 3, column));
        assertActiveRowsAllocated(buffer);

        buffer.scrollDownOneLine(0, 4, 5L);
        assertEquals(1, buffer.getActiveTranscriptRows());
        assertEquals(5, buffer.getActiveRows());
        for (int column = 0; column < 6; column++) assertEquals(5L, styleAt(buffer, 3, column));
        assertActiveRowsAllocated(buffer);

        writeText(buffer, 0, 3, "ok", 6L);
        assertEquals("hello\n\n\n\nok", buffer.getTranscriptText());
        buffer.blockSet(2, 3, 2, 1, '!', 8L);
        buffer.blockCopy(0, 3, 4, 1, 2, 2);
        assertEquals("hello\n\n\n  ok!!\nok!!", buffer.getTranscriptText());
        assertEquals("\n\n  ok!!\nok!!", buffer.getSelectedText(0, 0, 5, 3));
        assertActiveRowsAllocated(buffer);

        buffer.clearTranscript();
        assertEquals(0, buffer.getActiveTranscriptRows());
        assertEquals(4, buffer.getActiveRows());
        assertEquals(4, allocatedRows(buffer));
        assertEquals("ok!!\nok!!", buffer.getTranscriptText());
        assertActiveRowsAllocated(buffer);

        buffer.resize(6, 3, 16, cursor, 4L, false);
        assertEquals(1, buffer.getActiveTranscriptRows());
        assertEquals(4, buffer.getActiveRows());
        assertEquals("ok!!\nok!!", buffer.getTranscriptText());
        assertActiveRowsAllocated(buffer);
    }

}
