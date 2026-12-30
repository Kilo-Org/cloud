package com.termux.terminal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class TerminalRowTest {

    private static final int WIDE = 0x4E00;
    private static final int COMBINING = 0x0301;

    @Test
    public void asciiRowsStayOnFastPathWithoutMetadata() {
        TerminalRow row = new TerminalRow(8, 0);
        for (int column = 0; column < 8; column++) row.setChar(column, 'a' + column, 0);

        assertTrue(!row.mHasNonOneWidthOrSurrogateChars);
        assertNull(row.mCellWidth);
        assertNull(row.mColumnStart);
        for (int column = 0; column <= 8; column++) assertEquals(column, row.findStartOfColumn(column));
    }

    @Test
    public void overwritingSingleAsciiCellAfterWideCharDoesNotShiftRow() {
        TerminalRow row = new TerminalRow(12, 0);
        row.setChar(0, WIDE, 0);
        assertEquals(11, row.getSpaceUsed());
        assertEquals(2, row.mCellWidth[0]);
        assertEquals(0, row.mCellWidth[1]);
        assertEquals(0, row.mColumnStart[1]);

        int spaceUsedBefore = row.getSpaceUsed();
        row.setChar(6, 'x', 0);

        assertEquals(spaceUsedBefore, row.getSpaceUsed());
        assertEquals(5, row.findStartOfColumn(6));
        assertEquals('x', row.mText[5]);
        assertEquals(1, row.mCellWidth[6]);
        assertEquals(2, row.mCellWidth[0]);
        assertEquals(0, row.mCellWidth[1]);
    }

    @Test
    public void wideCharacterOverwriteTransitionsStayConsistent() {
        TerminalRow row = new TerminalRow(8, 0);
        row.setChar(0, WIDE, 0);
        row.setChar(0, 'z', 0);

        assertEquals(1, row.mCellWidth[0]);
        assertEquals(1, row.mCellWidth[1]);
        assertEquals(0, row.findStartOfColumn(0));
        assertEquals(1, row.findStartOfColumn(1));
        assertEquals('z', row.mText[0]);
        assertEquals(' ', row.mText[1]);

        row.setChar(0, WIDE, 0);
        row.setChar(1, 'q', 0);
        assertEquals(1, row.mCellWidth[0]);
        assertEquals(1, row.mCellWidth[1]);
        assertEquals(' ', row.mText[0]);
        assertEquals('q', row.mText[1]);
    }

    @Test
    public void wideCharacterOverLastColumnThrows() {
        TerminalRow row = new TerminalRow(6, 0);
        assertThrows(IllegalArgumentException.class, () -> row.setChar(5, WIDE, 0));
    }

    @Test
    public void combiningMarksAreCappedAndKeepColumnStartsStable() {
        TerminalRow row = new TerminalRow(4, 0);
        row.setChar(0, 'e', 0);
        for (int i = 0; i < TerminalRow.MAX_COMBINING_CODE_POINTS_PER_CELL + 5; i++) {
            row.setChar(0, COMBINING, 0);
        }

        int expectedColumnZeroChars = 1 + TerminalRow.MAX_COMBINING_CODE_POINTS_PER_CELL;
        assertEquals(expectedColumnZeroChars, row.findStartOfColumn(1));
        assertEquals(expectedColumnZeroChars + 3, row.getSpaceUsed());
        assertEquals(0, row.mColumnStart[0]);
        assertEquals(expectedColumnZeroChars, row.mColumnStart[1]);
        assertEquals(expectedColumnZeroChars + 1, row.findStartOfColumn(2));
    }

    @Test
    public void surrogatePairUsesTwoCharsForOneWideCell() {
        TerminalRow row = new TerminalRow(6, 0);
        int emoji = 0x1F600;
        row.setChar(0, emoji, 0);

        assertEquals(2, row.mCellWidth[0]);
        assertEquals(0, row.mCellWidth[1]);
        assertEquals(0, row.findStartOfColumn(0));
        assertEquals(0, row.findStartOfColumn(1));
        assertEquals(2, row.findStartOfColumn(2));
        assertEquals(Character.charCount(emoji), row.mColumnStart[2]);
        assertEquals(Character.highSurrogate(emoji), row.mText[0]);
        assertEquals(Character.lowSurrogate(emoji), row.mText[1]);
    }

    @Test
    public void copyIntervalStartingAtWideContinuationCopiesSpaceAndKeepsMetadata() {
        TerminalRow source = new TerminalRow(6, 0);
        source.setChar(0, WIDE, 0);
        source.setChar(2, 'A', 0);
        source.setChar(3, 'B', 0);

        TerminalRow destination = new TerminalRow(6, 0);
        destination.copyInterval(source, 1, 4, 0);

        assertTrue(destination.mHasNonOneWidthOrSurrogateChars);
        assertEquals(0, destination.findStartOfColumn(0));
        assertEquals(1, destination.findStartOfColumn(1));
        assertEquals(2, destination.findStartOfColumn(2));
        assertEquals(3, destination.findStartOfColumn(3));
        assertEquals(' ', destination.mText[0]);
        assertEquals('A', destination.mText[1]);
        assertEquals('B', destination.mText[2]);
    }

    @Test
    public void clearOnlyResetsActiveColumnsAndReusesMetadataArrays() {
        TerminalRow row = new TerminalRow(6, 0);
        row.setChar(0, WIDE, 0);
        row.setChar(2, 'A', 0);
        int[] cellWidth = row.mCellWidth;
        int[] columnStart = row.mColumnStart;
        assertNotNull(cellWidth);
        assertNotNull(columnStart);
        assertTrue(row.mText.length > 6);
        for (int charIndex = 6; charIndex < row.mText.length; charIndex++) {
            row.mText[charIndex] = 'Z';
        }

        row.clear(7);

        assertSame(cellWidth, row.mCellWidth);
        assertSame(columnStart, row.mColumnStart);
        assertTrue(!row.mHasNonOneWidthOrSurrogateChars);
        assertEquals(6, row.getSpaceUsed());
        for (int column = 0; column < 6; column++) assertEquals(' ', row.mText[column]);
        for (int charIndex = 6; charIndex < row.mText.length; charIndex++) {
            assertEquals('Z', row.mText[charIndex]);
        }
        for (int column = 0; column < 6; column++) assertEquals(7, row.getStyle(column));
        for (int column = 0; column <= 6; column++) assertEquals(column, row.findStartOfColumn(column));
    }

    @Test
    public void clearRestoresAsciiFastPathAndRebuildsRetainedMetadataInPlace() {
        TerminalRow row = new TerminalRow(6, 0);
        row.setChar(0, WIDE, 0);
        int[] cellWidth = row.mCellWidth;
        int[] columnStart = row.mColumnStart;

        row.clear(3);
        row.setChar(0, 'x', 0);
        row.setChar(2, WIDE, 0);

        assertSame(cellWidth, row.mCellWidth);
        assertSame(columnStart, row.mColumnStart);
        assertEquals(2, row.mCellWidth[2]);
        assertEquals(0, row.mCellWidth[3]);
        assertEquals('x', row.mText[0]);
        assertEquals(' ', row.mText[1]);
        assertEquals(2, row.mColumnStart[2]);
        assertEquals(2, row.mColumnStart[3]);
        assertEquals(2, row.findStartOfColumn(2));
        assertEquals(2, row.findStartOfColumn(3));
        assertEquals(4, row.findStartOfColumn(4));
        assertEquals(5, row.findStartOfColumn(5));
    }
}
