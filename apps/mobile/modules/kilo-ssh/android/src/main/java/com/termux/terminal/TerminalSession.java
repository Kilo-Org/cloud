package com.termux.terminal;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * A terminal screen that exchanges bytes with a {@link TerminalTransport} instead of a local pty.
 * <p>
 * All terminal emulation and callback methods must be performed on the main thread. Output has to be
 * fed with {@link #appendOutput(byte[], int, int)} on the main thread as well.
 */
public final class TerminalSession extends TerminalOutput {

    public final String mHandle = UUID.randomUUID().toString();

    TerminalEmulator mEmulator;

    /** Buffer to write translate code points into utf8 before writing to the transport */
    private final byte[] mUtf8InputBuffer = new byte[5];

    /** Reusable buffer for batching multiple code points into one transport write. */
    private byte[] mUtf8InputBatchBuffer = new byte[0];

    /** Callback which gets notified when a session finishes or changes title. */
    TerminalSessionClient mClient;

    /** Set by the application for user identification of session, not by terminal. */
    public String mSessionName;

    private final Integer mTranscriptRows;
    private final TerminalTransport mTransport;
    private final int[] mDefaultColors;

    private boolean mClosed;
    private int mExitStatus;

    private static final String LOG_TAG = "TerminalSession";

    public TerminalSession(TerminalTransport transport, TerminalSessionClient client, Integer transcriptRows) {
        this(transport, client, transcriptRows, TerminalColors.COLOR_SCHEME.mDefaultColors);
    }

    public TerminalSession(TerminalTransport transport, TerminalSessionClient client, Integer transcriptRows, int[] defaultColors) {
        mTransport = transport;
        mClient = client;
        mTranscriptRows = transcriptRows;
        mDefaultColors = defaultColors;
    }

    /**
     * @param client The {@link TerminalSessionClient} interface implementation to allow
     *               for communication between {@link TerminalSession} and its client.
     */
    public void updateTerminalSessionClient(TerminalSessionClient client) {
        mClient = client;

        if (mEmulator != null)
            mEmulator.updateTerminalSessionClient(client);
    }

    /** Inform the transport of the new size and reflow or initialize the emulator. */
    public void updateSize(int columns, int rows) {
        if (mEmulator == null) {
            initializeEmulator(columns, rows);
        } else {
            mTransport.resize(columns, rows);
            mEmulator.resize(columns, rows);
        }
    }

    /** The terminal title as set through escape sequences or null if none set. */
    public String getTitle() {
        return (mEmulator == null) ? null : mEmulator.getTitle();
    }

    /**
     * Set the terminal emulator's window size.
     *
     * @param columns The number of columns in the terminal window.
     * @param rows    The number of rows in the terminal window.
     */
    public void initializeEmulator(int columns, int rows) {
        mEmulator = new TerminalEmulator(this, columns, rows, mTranscriptRows, mClient, mDefaultColors);
        mTransport.resize(columns, rows);
    }

    /** Write data to the other end of the transport. */
    @Override
    public void write(byte[] data, int offset, int count) {
        mTransport.write(data, offset, count);
    }

    /** Write the Unicode code point to the terminal encoded in UTF-8. */
    public void writeCodePoint(boolean prependEscape, int codePoint) {
        validateCodePoint(codePoint);
        int bufferPosition = encodeCodePoint(mUtf8InputBuffer, 0, prependEscape, codePoint);
        write(mUtf8InputBuffer, 0, bufferPosition);
    }

    /**
     * Write the Unicode code points to the terminal encoded in UTF-8.
     * <p>
     * Small batches use a single transport write. Large batches are chunked so the reusable
     * buffer stays bounded regardless of the IME commit size.
     */
    public void writeCodePoints(boolean prependEscape, int[] codePoints, int count) {
        if (count <= 0) return;

        for (int i = 0; i < count; i++) {
            validateCodePoint(codePoints[i]);
        }

        final int maxBatchBytes = 5120;
        int requiredCapacity = count > maxBatchBytes / 5 ? maxBatchBytes : count * 5;
        if (mUtf8InputBatchBuffer.length < requiredCapacity) {
            mUtf8InputBatchBuffer = new byte[requiredCapacity];
        }

        int maxChunkCount = mUtf8InputBatchBuffer.length / 5;
        int offset = 0;
        while (offset < count) {
            int chunkCount = Math.min(count - offset, maxChunkCount);
            int bufferPosition = 0;
            for (int i = 0; i < chunkCount; i++) {
                bufferPosition = encodeCodePoint(mUtf8InputBatchBuffer, bufferPosition, prependEscape, codePoints[offset + i]);
            }
            write(mUtf8InputBatchBuffer, 0, bufferPosition);
            offset += chunkCount;
        }
    }

    private static void validateCodePoint(int codePoint) {
        if (codePoint > 1114111 || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
            throw new IllegalArgumentException("Invalid code point: " + codePoint);
        }
    }

    private static int encodeCodePoint(byte[] buffer, int bufferPosition, boolean prependEscape, int codePoint) {
        if (prependEscape) buffer[bufferPosition++] = 27;

        if (codePoint <= /* 7 bits */0b1111111) {
            buffer[bufferPosition++] = (byte) codePoint;
        } else if (codePoint <= /* 11 bits */0b11111111111) {
            buffer[bufferPosition++] = (byte) (0b11000000 | (codePoint >> 6));
            buffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        } else if (codePoint <= /* 16 bits */0b1111111111111111) {
            buffer[bufferPosition++] = (byte) (0b11100000 | (codePoint >> 12));
            buffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 6) & 0b111111));
            buffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        } else {
            buffer[bufferPosition++] = (byte) (0b11110000 | (codePoint >> 18));
            buffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 12) & 0b111111));
            buffer[bufferPosition++] = (byte) (0b10000000 | ((codePoint >> 6) & 0b111111));
            buffer[bufferPosition++] = (byte) (0b10000000 | (codePoint & 0b111111));
        }
        return bufferPosition;
    }

    public TerminalEmulator getEmulator() {
        return mEmulator;
    }

    /** Notify the {@link #mClient} that the screen has changed. */
    protected void notifyScreenUpdate() {
        mClient.onTextChanged(this);
    }

    /** Feed bytes received from the transport into the emulator. Must be called on the main thread. */
    public void appendOutput(byte[] data, int offset, int count) {
        if (mEmulator == null) return;
        mEmulator.append(data, offset, count);
        notifyScreenUpdate();
    }

    /** Feed the first range of a batched drain without notifying the client yet. */
    public void appendOutputDeferred(byte[] data, int offset, int count) {
        if (mEmulator == null) return;
        mEmulator.append(data, offset, count);
    }

    /** Feed a subsequent range of the same logical drain without resetting per-append budgets. */
    public void appendOutputContinuation(byte[] data, int offset, int count) {
        if (mEmulator == null) return;
        mEmulator.appendContinued(data, offset, count);
    }

    /** Notify the client once after a batched drain finishes appending its segments. */
    public void notifyOutputDrained() {
        if (mEmulator != null) notifyScreenUpdate();
    }

    /** Reset state for terminal emulator state. */
    public void reset() {
        mEmulator.reset();
        notifyScreenUpdate();
    }

    /** Finish this terminal session by closing the transport. */
    public void finishIfRunning() {
        if (isRunning()) mTransport.close();
    }

    /** Report that the transport closed. Must be called on the main thread. */
    public void notifyTransportClosed(int exitStatus, String error) {
        mClosed = true;
        mExitStatus = exitStatus;

        StringBuilder description = new StringBuilder("\r\n[Connection closed");
        if (error != null) {
            description.append(": ").append(error);
        } else if (exitStatus != 0) {
            description.append(" (code ").append(exitStatus).append(')');
        }
        description.append(']');

        byte[] bytesToWrite = description.toString().getBytes(StandardCharsets.UTF_8);
        appendOutput(bytesToWrite, 0, bytesToWrite.length);

        mClient.onSessionFinished(this);
    }

    public synchronized boolean isRunning() {
        return !mClosed;
    }

    /** Only valid if not {@link #isRunning()}. */
    public synchronized int getExitStatus() {
        return mExitStatus;
    }

    @Override
    public void titleChanged(String oldTitle, String newTitle) {
        mClient.onTitleChanged(this);
    }

    @Override
    public void onCopyTextToClipboard(String text) {
        mClient.onCopyTextToClipboard(this, text);
    }

    @Override
    public void onPasteTextFromClipboard() {
        mClient.onPasteTextFromClipboard(this);
    }

    @Override
    public void onBell() {
        mClient.onBell(this);
    }

    @Override
    public void onColorsChanged() {
        mClient.onColorsChanged(this);
    }

}
