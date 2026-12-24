package com.termux.terminal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.nio.charset.StandardCharsets;

public class TerminalEmulatorSecurityTest {

    private static final class StubOutput extends TerminalOutput {
        int colorsChangedCount;
        final StringBuilder written = new StringBuilder();

        @Override
        public void write(byte[] data, int offset, int count) {
            written.append(new String(data, offset, count, StandardCharsets.UTF_8));
        }

        @Override
        public void titleChanged(String oldTitle, String newTitle) {}

        @Override
        public void onCopyTextToClipboard(String text) {}

        @Override
        public void onPasteTextFromClipboard() {}

        @Override
        public void onBell() {}

        @Override
        public void onColorsChanged() {
            colorsChangedCount++;
        }
    }

    private static final class StubClient implements TerminalSessionClient {
        @Override public void onTextChanged(TerminalSession changedSession) {}
        @Override public void onTitleChanged(TerminalSession changedSession) {}
        @Override public void onSessionFinished(TerminalSession finishedSession) {}
        @Override public void onCopyTextToClipboard(TerminalSession session, String text) {}
        @Override public void onPasteTextFromClipboard(TerminalSession session) {}
        @Override public void onBell(TerminalSession session) {}
        @Override public void onColorsChanged(TerminalSession session) {}
        @Override public void onTerminalCursorStateChange(boolean state) {}
        @Override public Integer getTerminalCursorStyle() { return TerminalEmulator.DEFAULT_TERMINAL_CURSOR_STYLE; }
        @Override public void logError(String tag, String message) {}
        @Override public void logWarn(String tag, String message) {}
        @Override public void logInfo(String tag, String message) {}
        @Override public void logDebug(String tag, String message) {}
        @Override public void logVerbose(String tag, String message) {}
        @Override public void logStackTraceWithMessage(String tag, String message, Exception e) {}
        @Override public void logStackTrace(String tag, Exception e) {}
    }

    private static void feed(TerminalEmulator emulator, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        emulator.append(bytes, bytes.length);
    }

    @Test
    public void csiSClampsHugeScrollCount() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 80, 24, 200, new StubClient());

        feed(emulator, "top-line\r\n");
        feed(emulator, "\u001b[2147483647S");

        // Clamped to at most mBottomMargin - mTopMargin (24 rows), not 2^31-1.
        assertTrue(
            "expected active transcript rows to stay bounded by one screen scroll, got "
                + emulator.getScreen().getActiveTranscriptRows(),
            emulator.getScreen().getActiveTranscriptRows() <= 24
        );
    }

    @Test
    public void csiRepClampsHugeRepeatCountForGraphicAndCombiningChars() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 20, 5, 200, new StubClient());

        feed(emulator, "A\u001b[2147483647b");
        // 20 * 5 = 100 repeats max -> bounded transcript growth.
        assertTrue(
            "expected transcript rows bounded after huge CSI REP, got "
                + emulator.getScreen().getActiveTranscriptRows(),
            emulator.getScreen().getActiveTranscriptRows() <= 6
        );
        String screenText = emulator.getScreen().getTranscriptText();
        assertTrue(screenText.contains("AAAAAAAAAAAAAAAAAAAA"));

        // Repeating a combining mark must also remain bounded and never crash.
        feed(emulator, "e\u0301\u001b[2147483647b");
        assertTrue(emulator.getScreen().getActiveTranscriptRows() <= 12);
    }

    @Test
    public void csiRepCapsCumulativeEmissionsWithinSingleAppend() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 20, 5, 500, new StubClient());

        // Pack 500 back-to-back huge REP sequences into a single append() chunk.
        StringBuilder burst = new StringBuilder();
        for (int i = 0; i < 500; i++) {
            burst.append("A\u001b[65535b");
        }
        feed(emulator, burst.toString());

        // On 20x5, per-append REP budget is 200 chars (10 rows) plus 500 literal 'A's (25 rows) = <= 40 rows,
        // instead of 500 * 100 = 50,000 emitted chars (2,500 rows).
        assertTrue(
            "expected transcript rows bounded by per-append REP budget, got "
                + emulator.getScreen().getActiveTranscriptRows(),
            emulator.getScreen().getActiveTranscriptRows() <= 45
        );
    }

    @Test
    public void osc104HandlesMalformedAndOutOfRangeColorParametersWithoutCrashing() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 80, 24, 100, new StubClient());

        int defaultColor1 = TerminalColors.COLOR_SCHEME.mDefaultColors[1];
        int defaultColor2 = TerminalColors.COLOR_SCHEME.mDefaultColors[2];
        int customColor1 = defaultColor1 ^ 0x00112233;
        int customColor2 = defaultColor2 ^ 0x00445566;
        emulator.mColors.mCurrentColors[1] = customColor1;
        emulator.mColors.mCurrentColors[2] = customColor2;
        output.colorsChangedCount = 0;

        // Out-of-range and negative indices must be ignored safely.
        feed(emulator, "\u001b]104;999999\u0007");
        feed(emulator, "\u001b]104;" + TextStyle.NUM_INDEXED_COLORS + "\u0007");
        feed(emulator, "\u001b]104;-1\u0007");
        assertEquals(0, output.colorsChangedCount);
        assertEquals(customColor1, emulator.mColors.mCurrentColors[1]);
        assertEquals(customColor2, emulator.mColors.mCurrentColors[2]);

        // Malformed parameter must break cleanly without StringIndexOutOfBoundsException.
        feed(emulator, "\u001b]104;abc\u0007");
        feed(emulator, "\u001b]104;abc;2\u0007");
        assertEquals(0, output.colorsChangedCount);
        assertEquals(customColor2, emulator.mColors.mCurrentColors[2]);

        // Trailing semicolon must not crash and must still reset valid preceding index.
        feed(emulator, "\u001b]104;1;\u0007");
        assertEquals(defaultColor1, emulator.mColors.mCurrentColors[1]);
        assertNotEquals(defaultColor2, emulator.mColors.mCurrentColors[2]);

        // Valid index resets cleanly.
        feed(emulator, "\u001b]104;2\u0007");
        assertEquals(defaultColor2, emulator.mColors.mCurrentColors[2]);
    }

    @Test
    public void terminalRowCapsCombiningMarksAndPreventsShortOverflow() {
        TerminalRow row = new TerminalRow(80, TextStyle.NORMAL);
        row.setChar(0, 'a', TextStyle.NORMAL);

        for (int i = 0; i < 40_000; i++) {
            row.setChar(0, 0x0301, TextStyle.NORMAL);
        }

        assertTrue("space used must stay positive", row.getSpaceUsed() > 0);
        assertEquals(
            80 + TerminalRow.MAX_COMBINING_CODE_POINTS_PER_CELL,
            row.getSpaceUsed()
        );
        int cellChars = row.findStartOfColumn(1) - row.findStartOfColumn(0);
        assertEquals(
            1 + TerminalRow.MAX_COMBINING_CODE_POINTS_PER_CELL,
            Character.codePointCount(row.mText, 0, cellChars)
        );
    }

    @Test
    public void dcsTermcapQueryIgnoresNonHexPayloadsAndContinues() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 80, 24, 100, new StubClient());

        // Malformed even-length payloads must not throw or be echoed back.
        feed(emulator, "\u001bP+qZZ\u001b\\");
        feed(emulator, "\u001bP+q-1\u001b\\");
        feed(emulator, "\u001bP+q 1\u001b\\");
        assertEquals("", output.written.toString());

        // Mixed invalid then valid parts still process the valid part without crashing.
        feed(emulator, "\u001bP+qZZ;544E\u001b\\");
        assertTrue(output.written.toString().startsWith("\u001bP1+r544E="));
    }

    @Test
    public void dcsTermcapQueryDecodesValidUppercaseAndLowercaseHex() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 80, 24, 100, new StubClient());

        feed(emulator, "\u001bP+q544E\u001b\\");
        assertTrue(output.written.toString().startsWith("\u001bP1+r544E="));

        output.written.setLength(0);
        feed(emulator, "\u001bP+q436f\u001b\\");
        assertTrue(output.written.toString().startsWith("\u001bP1+r436f="));
    }
}
