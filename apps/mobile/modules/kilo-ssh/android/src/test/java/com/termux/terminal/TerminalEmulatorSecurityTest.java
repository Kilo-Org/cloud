package com.termux.terminal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;

public class TerminalEmulatorSecurityTest {

    private static final class StubOutput extends TerminalOutput {
        int colorsChangedCount;
        final ByteArrayOutputStream written = new ByteArrayOutputStream();

        @Override
        public void write(byte[] data, int offset, int count) {
            written.write(data, offset, count);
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
        int errorCount;

        @Override public void onTextChanged(TerminalSession changedSession) {}
        @Override public void onTitleChanged(TerminalSession changedSession) {}
        @Override public void onSessionFinished(TerminalSession finishedSession) {}
        @Override public void onCopyTextToClipboard(TerminalSession session, String text) {}
        @Override public void onPasteTextFromClipboard(TerminalSession session) {}
        @Override public void onBell(TerminalSession session) {}
        @Override public void onColorsChanged(TerminalSession session) {}
        @Override public void onTerminalCursorStateChange(boolean state) {}
        @Override public Integer getTerminalCursorStyle() { return TerminalEmulator.DEFAULT_TERMINAL_CURSOR_STYLE; }
        @Override public void logError(String tag, String message) {
            errorCount++;
        }
        @Override public void logWarn(String tag, String message) {}
        @Override public void logInfo(String tag, String message) {}
        @Override public void logDebug(String tag, String message) {}
        @Override public void logVerbose(String tag, String message) {}
        @Override public void logStackTraceWithMessage(String tag, String message, Exception e) {}
        @Override public void logStackTrace(String tag, Exception e) {}
    }

    private static final class StubTransport implements TerminalTransport {
        final ByteArrayOutputStream written = new ByteArrayOutputStream();

        @Override public void write(byte[] data, int offset, int count) {
            written.write(data, offset, count);
        }

        @Override public void resize(int columns, int rows) {}

        @Override public void close() {}
    }

    private static void feed(TerminalEmulator emulator, String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        emulator.append(bytes, bytes.length);
    }

    @Test
    public void pasteSanitizesControlsNormalizesNewlinesAndWrapsWhenBracketed() {
        StubTransport transport = new StubTransport();
        TerminalSession session = new TerminalSession(transport, new StubClient(), 200);
        session.updateSize(80, 24);
        TerminalEmulator emulator = session.getEmulator();

        emulator.paste("echo\u001b[31m\tok\u0085\r\nnext\nline");
        assertEquals(
            "echo[31m\tok\rnext\rline",
            new String(transport.written.toByteArray(), StandardCharsets.UTF_8)
        );

        transport.written.reset();
        feed(emulator, "\u001b[?2004h");
        emulator.paste("a\r\nb");
        assertEquals(
            "\u001b[200~a\rb\u001b[201~",
            new String(transport.written.toByteArray(), StandardCharsets.UTF_8)
        );

        transport.written.reset();
        feed(emulator, "\u001b[?2004l");
        emulator.paste("a\u0000b\u0003c\u0004d\u0008e\u000bf\u000cg\u000fh\u001ai\u001bj\u001fk\u007fl");
        assertEquals(
            "abcdefghijkl",
            new String(transport.written.toByteArray(), StandardCharsets.UTF_8)
        );

        transport.written.reset();
        feed(emulator, "\u001b[?2004h");
        emulator.paste("\u0003\u0004\u000b\u000c\u000f\u001a\u001b\u007f\u0085");
        assertEquals(
            "",
            new String(transport.written.toByteArray(), StandardCharsets.UTF_8)
        );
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
    public void dcsQueryTermcapRejectsMalformedHexAndKeepsValidResponses() {
        StubOutput output = new StubOutput();
        StubClient client = new StubClient();
        TerminalEmulator emulator = new TerminalEmulator(output, 80, 24, 100, client);

        // Malformed, signed, control, and non-ASCII inputs must neither throw nor be echoed back.
        String[] malformed = {
            "\u001bP+qZZ\u001b\\",
            "\u001bP+q+1\u001b\\",
            "\u001bP+q-1\u001b\\",
            "\u001bP+q\u0001\u0002\u001b\\",
            "\u001bP+q\u00e9\u00e9\u001b\\",
            "\u001bP+q0g\u001b\\",
            "\u001bP+q5\u001b\\",
        };
        for (String sequence : malformed) {
            feed(emulator, sequence);
        }
        assertEquals("", new String(output.written.toByteArray(), StandardCharsets.UTF_8));
        assertEquals(malformed.length, client.errorCount);

        // Malformed input must leave the emulator outside of the DCS sequence.
        feed(emulator, "A");
        assertEquals("", new String(output.written.toByteArray(), StandardCharsets.UTF_8));
        assertTrue(emulator.getScreen().getTranscriptText().contains("A"));
        output.written.reset();

        // A malformed part must not prevent later valid parts from being answered.
        feed(emulator, "\u001bP+qZZ;544e\u001b\\");
        assertEquals(
            "\u001bP1+r544e=787465726D\u001b\\",
            new String(output.written.toByteArray(), StandardCharsets.UTF_8)
        );
        assertEquals(malformed.length + 1, client.errorCount);
        output.written.reset();

        // Valid uppercase and lowercase hex queries keep the existing responses.
        feed(emulator, "\u001bP+q544E\u001b\\");
        assertEquals(
            "\u001bP1+r544E=787465726D\u001b\\",
            new String(output.written.toByteArray(), StandardCharsets.UTF_8)
        );
        output.written.reset();
        feed(emulator, "\u001bP+q436f;7879\u001b\\");
        assertEquals(
            "\u001bP1+r436f=323536\u001b\\\u001bP0+r7879\u001b\\",
            new String(output.written.toByteArray(), StandardCharsets.UTF_8)
        );
        assertEquals(malformed.length + 1, client.errorCount);
    }

    @Test
    public void decdcClearsColumnsAtCursorColumnWithoutUsingCursorRowAsColumn() {
        TerminalEmulator lowerRow = new TerminalEmulator(new StubOutput(), 10, 4, 100, new StubClient());
        feed(lowerRow, "\u001b[1;1HABCDEFGHIJ");
        feed(lowerRow, "\u001b[3;1H\u001b[2'~");
        assertEquals("CDEFGHIJ", lowerRow.getScreen().getTranscriptText());

        TerminalEmulator upperRow = new TerminalEmulator(new StubOutput(), 10, 4, 100, new StubClient());
        feed(upperRow, "\u001b[1;1HABCDEFGHIJ\u001b[1;3H\u001b[2'~");
        assertEquals("ABEFGHIJ", upperRow.getScreen().getTranscriptText());

        TerminalEmulator margins = new TerminalEmulator(new StubOutput(), 10, 4, 100, new StubClient());
        feed(margins, "\u001b[3;1H0123456789\u001b[?69h\u001b[2;8s\u001b[3;4H\u001b[2'~");
        assertEquals("012567  89", margins.getScreen().getTranscriptText());
    }

    @Test
    public void decCaraAndDecRaraClampCoordinatesWithinMargins() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 6, 5, 100, new StubClient());

        feed(emulator, "\u001b[?6h\u001b[?69h");
        feed(emulator, "\u001b[4;5r");
        feed(emulator, "\u001b[4;5s");

        feed(emulator, "\u001b[1;1;5;5;1$r");
        assertEquals(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(3, 3))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
        assertEquals(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(4, 4))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
        assertEquals(
            0,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(2, 3))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
        assertEquals(
            0,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(3, 2))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );

        feed(emulator, "\u001b[;;;;1$t");
        assertEquals(
            0,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(3, 3))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
        assertEquals(
            0,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(4, 4))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );

        feed(emulator, "\u001b[1;1;5;5;1$r");
        feed(emulator, "\u001b[99;99;99;99;1$t");
        assertEquals(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(3, 3))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
        assertEquals(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            TextStyle.decodeEffect(emulator.getScreen().getStyleAt(4, 4))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
    }

    @Test
    public void setOrClearEffectClampsOutOfBoundsCoordinates() {
        TerminalBuffer buffer = new TerminalBuffer(6, 100, 5);

        buffer.setOrClearEffect(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            true,
            false,
            true,
            -3,
            99,
            -2,
            -4,
            99,
            99
        );

        for (int row = 0; row < 5; row++) {
            for (int column = 0; column < 6; column++) {
                assertEquals(
                    TextStyle.CHARACTER_ATTRIBUTE_BOLD,
                    TextStyle.decodeEffect(buffer.getStyleAt(row, column))
                        & TextStyle.CHARACTER_ATTRIBUTE_BOLD
                );
            }
        }

        buffer.setOrClearEffect(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            false,
            false,
            true,
            0,
            6,
            0,
            4,
            2,
            2
        );
        buffer.setOrClearEffect(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            false,
            false,
            true,
            0,
            6,
            5,
            0,
            10,
            6
        );
        assertEquals(
            TextStyle.CHARACTER_ATTRIBUTE_BOLD,
            TextStyle.decodeEffect(buffer.getStyleAt(0, 0))
                & TextStyle.CHARACTER_ATTRIBUTE_BOLD
        );
    }

    @Test
    public void wideCharacterAtLastColumnOutsideHorizontalMarginsWrapsWhenAutowrapEnabled() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 10, 4, 100, new StubClient());

        feed(emulator, "\u001b[?69h");
        feed(emulator, "\u001b[1;5s");
        feed(emulator, "\u001b[10G");
        feed(emulator, "\u4e00");

        assertTrue(emulator.getScreen().getTranscriptText().contains("\u4e00"));
    }

    @Test
    public void wideCharacterAtLastColumnOutsideHorizontalMarginsIsIgnoredWhenAutowrapDisabled() {
        StubOutput output = new StubOutput();
        TerminalEmulator emulator = new TerminalEmulator(output, 10, 4, 100, new StubClient());

        feed(emulator, "\u001b[?7l");
        feed(emulator, "\u001b[?69h");
        feed(emulator, "\u001b[1;5s");
        feed(emulator, "\u001b[10G");
        feed(emulator, "\u4e00X");

        String screenText = emulator.getScreen().getTranscriptText();
        assertTrue(screenText.endsWith("X"));
        assertTrue(!screenText.contains("\u4e00"));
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
}
