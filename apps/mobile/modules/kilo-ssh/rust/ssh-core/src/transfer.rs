//! Chunked, cancellable, progress-reporting file transfers.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use russh_sftp::client::RawSftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::task::JoinHandle;

use crate::error::{SshError, local_io, sftp_error};
use crate::sftp::{CancelToken, TransferProgress};

/// Upper bound on bytes requested per read/write packet.
const CHUNK_BYTES: usize = 256 * 1024;
/// Preferred read chunk size for pipelined SFTP downloads (matches OpenSSH/russh-sftp framing).
const PIPELINED_READ_CHUNK_BYTES: u32 = 32 * 1024;
/// Maximum concurrent in-flight SFTP read or write requests per transfer.
const MAX_CONCURRENT_OPS: usize = 16;
/// Shortest gap between two progress callbacks.
const REPORT_INTERVAL: Duration = Duration::from_millis(100);
/// Suffix of the staging file a transfer writes before renaming it into place.
const STAGING_SUFFIX: &str = ".part";
/// Hard ceiling on bytes written by a single SFTP download into the app sandbox.
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub(crate) struct TransferLimits {
    pub(crate) read_len: u32,
    pub(crate) write_len: u32,
}

#[async_trait]
trait DownloadSource: Send + Sync {
    async fn read_chunk(&self, offset: u64, max_len: u32) -> Result<Vec<u8>, SshError>;
}

struct RawSftpDownloadSource {
    session: Arc<RawSftpSession>,
    handle: Arc<str>,
    remote: Arc<str>,
}

#[async_trait]
impl DownloadSource for RawSftpDownloadSource {
    async fn read_chunk(&self, offset: u64, max_len: u32) -> Result<Vec<u8>, SshError> {
        match self
            .session
            .read(self.handle.as_ref(), offset, max_len)
            .await
        {
            Ok(data) => Ok(data.data),
            Err(russh_sftp::client::error::Error::Status(status))
                if status.status_code == StatusCode::Eof =>
            {
                Ok(Vec::new())
            }
            Err(error) => Err(sftp_error(&self.remote, error)),
        }
    }
}

struct PendingRead {
    requested_len: u32,
    task: JoinHandle<Result<Vec<u8>, SshError>>,
}

fn abort_pending_reads(pending: &mut VecDeque<PendingRead>) {
    while let Some(item) = pending.pop_front() {
        item.task.abort();
    }
}

fn abort_pending_writes(pending: &mut VecDeque<JoinHandle<Result<u64, SshError>>>) {
    while let Some(task) = pending.pop_front() {
        task.abort();
    }
}

/// Copies a remote file into the app sandbox.
pub(crate) async fn download(
    session: Arc<RawSftpSession>,
    limits: TransferLimits,
    remote: &str,
    local: &Path,
    progress: Option<Arc<dyn TransferProgress>>,
    cancel: &CancelToken,
) -> Result<u64, SshError> {
    let staged = staging_path(local);
    let attributes = session
        .stat(remote.to_string())
        .await
        .map_err(|error| sftp_error(remote, error))?
        .attrs;
    if let Some(expected) = attributes.size
        && expected > MAX_DOWNLOAD_BYTES
    {
        return finish_download(
            Err(download_size_limit_error(
                remote,
                expected,
                MAX_DOWNLOAD_BYTES,
            )),
            &staged,
            local,
        )
        .await;
    }
    let mut target = File::create(&staged)
        .await
        .map_err(|error| local_io(&staged, error))?;

    let result = async {
        let handle = session
            .open(remote.to_string(), OpenFlags::READ, FileAttributes::empty())
            .await
            .map_err(|error| sftp_error(remote, error))?
            .handle;
        let chunk_len = limits
            .read_len
            .min(PIPELINED_READ_CHUNK_BYTES)
            .clamp(1, CHUNK_BYTES as u32);
        let source = Arc::new(RawSftpDownloadSource {
            session: Arc::clone(&session),
            handle: Arc::from(handle.as_str()),
            remote: Arc::from(remote),
        });
        let mut reporter = Reporter::new(progress, attributes.size);
        let copy_result = copy_download_bounded(
            source,
            &mut target,
            &staged,
            remote,
            attributes.size,
            MAX_DOWNLOAD_BYTES,
            chunk_len,
            &mut reporter,
            cancel,
        )
        .await;
        let close_result = session
            .close(handle)
            .await
            .map_err(|error| sftp_error(remote, error));
        match copy_result {
            Ok(transferred) => {
                close_result?;
                Ok(transferred)
            }
            Err(error) => {
                let _ = close_result;
                Err(error)
            }
        }
    }
    .await;

    finish_download(result, &staged, local).await
}

#[allow(clippy::too_many_arguments)]
async fn copy_download_bounded<S, W>(
    source: Arc<S>,
    target: &mut W,
    staged: &Path,
    remote: &str,
    expected: Option<u64>,
    max_bytes: u64,
    chunk_len: u32,
    reporter: &mut Reporter,
    cancel: &CancelToken,
) -> Result<u64, SshError>
where
    S: DownloadSource + 'static,
    W: AsyncWrite + Unpin,
{
    if let Some(expected) = expected
        && expected > max_bytes
    {
        return Err(download_size_limit_error(remote, expected, max_bytes));
    }

    let mut pending: VecDeque<PendingRead> = VecDeque::with_capacity(MAX_CONCURRENT_OPS);
    let mut max_in_flight = MAX_CONCURRENT_OPS;
    let mut next_offset = 0u64;
    let mut transferred = 0u64;

    loop {
        if cancel.is_cancelled() {
            abort_pending_reads(&mut pending);
            return Err(SshError::Cancelled);
        }

        while pending.len() < max_in_flight {
            // Stop scheduling speculative reads once offsets pass max_bytes + 1
            // (keep one read past max_bytes so a malicious stream exceeding the
            // cap is detected rather than silently truncated).
            if next_offset > max_bytes && !pending.is_empty() {
                break;
            }
            let offset = next_offset;
            let requested_len = chunk_len;
            let reader = Arc::clone(&source);
            let task = tokio::spawn(async move { reader.read_chunk(offset, requested_len).await });
            pending.push_back(PendingRead {
                requested_len,
                task,
            });
            next_offset = next_offset.saturating_add(u64::from(requested_len));
        }

        let Some(front) = pending.pop_front() else {
            break;
        };
        let chunk = match front.task.await {
            Ok(Ok(data)) => data,
            Ok(Err(error)) => {
                abort_pending_reads(&mut pending);
                return Err(error);
            }
            Err(join_error) => {
                abort_pending_reads(&mut pending);
                return Err(SshError::Protocol {
                    message: format!("download read task failed for {remote}: {join_error}"),
                });
            }
        };

        if chunk.is_empty() {
            abort_pending_reads(&mut pending);
            break;
        }
        let next = transferred.saturating_add(chunk.len() as u64);
        if next > max_bytes {
            abort_pending_reads(&mut pending);
            return Err(download_size_limit_error(remote, next, max_bytes));
        }
        if let Err(error) = target
            .write_all(&chunk)
            .await
            .map_err(|error| local_io(staged, error))
        {
            abort_pending_reads(&mut pending);
            return Err(error);
        }
        transferred = next;
        reporter.advance(transferred);

        // If the server returned fewer bytes than requested before EOF,
        // speculative reads at higher offsets would skip bytes; discard them,
        // drop to sequential reads to avoid request amplification, and resume
        // from the exact next offset.
        if (chunk.len() as u32) < front.requested_len {
            abort_pending_reads(&mut pending);
            max_in_flight = 1;
            next_offset = transferred;
        }
    }

    validate_download_size(transferred, expected, remote)?;
    target
        .flush()
        .await
        .map_err(|error| local_io(staged, error))?;
    reporter.finish(transferred);

    Ok(transferred)
}

fn download_size_limit_error(remote: &str, bytes: u64, max_bytes: u64) -> SshError {
    SshError::OutputLimit {
        message: format!(
            "download for {remote} exceeded {max_bytes} byte limit (at {bytes} bytes)"
        ),
    }
}

fn validate_download_size(
    transferred: u64,
    expected: Option<u64>,
    remote: &str,
) -> Result<(), SshError> {
    if let Some(expected) = expected
        && transferred < expected
    {
        return Err(SshError::Protocol {
            message: format!(
                "short read for {remote}: expected {expected} bytes, received {transferred}"
            ),
        });
    }
    Ok(())
}

async fn finish_download(
    result: Result<u64, SshError>,
    staged: &Path,
    local: &Path,
) -> Result<u64, SshError> {
    match result {
        Ok(transferred) => {
            tokio::fs::rename(staged, local)
                .await
                .map_err(|error| local_io(local, error))?;
            Ok(transferred)
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(staged).await;
            Err(error)
        }
    }
}

/// Copies a file from the app sandbox to the server.
pub(crate) async fn upload(
    session: Arc<RawSftpSession>,
    limits: TransferLimits,
    local: &Path,
    remote: &str,
    progress: Option<Arc<dyn TransferProgress>>,
    cancel: &CancelToken,
) -> Result<u64, SshError> {
    let mut source = File::open(local)
        .await
        .map_err(|error| local_io(local, error))?;
    let total = source
        .metadata()
        .await
        .map_err(|error| local_io(local, error))?
        .len();
    let staged = format!("{remote}{STAGING_SUFFIX}");
    let handle = session
        .open(
            staged.clone(),
            OpenFlags::CREATE | OpenFlags::TRUNCATE | OpenFlags::WRITE,
            FileAttributes::empty(),
        )
        .await
        .map_err(|error| sftp_error(remote, error))?
        .handle;

    let write_result = async {
        let mut reporter = Reporter::new(progress, Some(total));
        let chunk_len = (limits.write_len as usize).clamp(1, CHUNK_BYTES);
        let mut buffer = vec![0u8; chunk_len];
        let mut pending: VecDeque<JoinHandle<Result<u64, SshError>>> =
            VecDeque::with_capacity(MAX_CONCURRENT_OPS);
        let mut offset = 0u64;
        let mut acknowledged = 0u64;
        let shared_handle: Arc<str> = Arc::from(handle.as_str());
        let shared_staged: Arc<str> = Arc::from(staged.as_str());

        loop {
            if cancel.is_cancelled() {
                abort_pending_writes(&mut pending);
                return Err(SshError::Cancelled);
            }
            if pending.len() >= MAX_CONCURRENT_OPS
                && let Some(task) = pending.pop_front()
            {
                let written = match task.await {
                    Ok(Ok(written)) => written,
                    Ok(Err(error)) => {
                        abort_pending_writes(&mut pending);
                        return Err(error);
                    }
                    Err(join_error) => {
                        abort_pending_writes(&mut pending);
                        return Err(SshError::Protocol {
                            message: format!("upload write task failed for {staged}: {join_error}"),
                        });
                    }
                };
                acknowledged += written;
                reporter.advance(acknowledged);
            }
            let read = match source
                .read(&mut buffer)
                .await
                .map_err(|error| local_io(local, error))
            {
                Ok(read) => read,
                Err(error) => {
                    abort_pending_writes(&mut pending);
                    return Err(error);
                }
            };
            if read == 0 {
                break;
            }
            let chunk = buffer[..read].to_vec();
            let write_offset = offset;
            let write_len = read as u64;
            offset += write_len;
            let writer = Arc::clone(&session);
            let h = Arc::clone(&shared_handle);
            let path = Arc::clone(&shared_staged);
            pending.push_back(tokio::spawn(async move {
                writer
                    .write(h.as_ref(), write_offset, chunk)
                    .await
                    .map_err(|error| sftp_error(&path, error))?;
                Ok(write_len)
            }));
        }

        while let Some(task) = pending.pop_front() {
            if cancel.is_cancelled() {
                task.abort();
                abort_pending_writes(&mut pending);
                return Err(SshError::Cancelled);
            }
            let written = match task.await {
                Ok(Ok(written)) => written,
                Ok(Err(error)) => {
                    abort_pending_writes(&mut pending);
                    return Err(error);
                }
                Err(join_error) => {
                    abort_pending_writes(&mut pending);
                    return Err(SshError::Protocol {
                        message: format!("upload write task failed for {staged}: {join_error}"),
                    });
                }
            };
            acknowledged += written;
            reporter.advance(acknowledged);
        }

        reporter.finish(acknowledged);
        Ok(acknowledged)
    }
    .await;

    let close_result = session
        .close(handle)
        .await
        .map_err(|error| sftp_error(&staged, error));

    let result = match write_result {
        Ok(transferred) => match close_result {
            Ok(_) => session
                .rename(staged.clone(), remote.to_string())
                .await
                .map(|_| transferred)
                .map_err(|error| sftp_error(remote, error)),
            Err(error) => Err(error),
        },
        Err(error) => {
            let _ = close_result;
            Err(error)
        }
    };

    if result.is_err() {
        let _ = session.remove(staged).await;
    }

    result
}

fn staging_path(local: &Path) -> PathBuf {
    let mut staged = local.as_os_str().to_os_string();
    staged.push(STAGING_SUFFIX);

    PathBuf::from(staged)
}

/// Turns a `file://` URL from the app sandbox into a path.
pub(crate) fn local_path(url: &str) -> Result<PathBuf, SshError> {
    let Some(rest) = url.strip_prefix("file://") else {
        return Ok(PathBuf::from(url));
    };
    let path = rest.strip_prefix("localhost").unwrap_or(rest);

    Ok(PathBuf::from(percent_decode(path)?))
}

fn percent_decode(input: &str) -> Result<String, SshError> {
    let bytes = input.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'%' {
            let digits = input
                .get(index + 1..index + 3)
                .ok_or_else(|| SshError::LocalIo {
                    message: format!("truncated escape in {input}"),
                })?;
            let byte = u8::from_str_radix(digits, 16).map_err(|_| SshError::LocalIo {
                message: format!("invalid escape %{digits} in {input}"),
            })?;
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }

    String::from_utf8(decoded).map_err(|_| SshError::LocalIo {
        message: format!("{input} is not valid UTF-8"),
    })
}

struct Reporter {
    sink: Option<Arc<dyn TransferProgress>>,
    total: Option<u64>,
    last: Option<Instant>,
    reported: Option<u64>,
}

impl Reporter {
    fn new(sink: Option<Arc<dyn TransferProgress>>, total: Option<u64>) -> Self {
        Self {
            sink,
            total,
            last: None,
            reported: None,
        }
    }

    fn advance(&mut self, transferred: u64) {
        let due = self
            .last
            .is_none_or(|last| last.elapsed() >= REPORT_INTERVAL);

        if due {
            self.report(transferred);
        }
    }

    fn finish(&mut self, transferred: u64) {
        if self.reported != Some(transferred) {
            self.report(transferred);
        }
    }

    fn report(&mut self, transferred: u64) {
        self.last = Some(Instant::now());
        self.reported = Some(transferred);

        if let Some(sink) = &self.sink {
            sink.on_progress(transferred, self.total);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[tokio::test]
    async fn short_download_preserves_destination_and_removes_staging() {
        let directory = std::env::temp_dir().join(format!(
            "ssh-short-download-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir(&directory).await.unwrap();
        let local = directory.join("download");
        let staged = staging_path(&local);
        tokio::fs::write(&local, b"original").await.unwrap();
        tokio::fs::write(&staged, b"short").await.unwrap();
        let result = validate_download_size(5, Some(10), "/remote").map(|()| 5);
        let error = finish_download(result, &staged, &local).await.unwrap_err();
        assert_eq!(error.category(), "Protocol");
        assert_eq!(tokio::fs::read(&local).await.unwrap(), b"original");
        assert!(!staged.exists());
        assert!(validate_download_size(0, None, "/remote").is_ok());
        assert!(validate_download_size(10, Some(10), "/remote").is_ok());
        assert!(validate_download_size(11, Some(10), "/remote").is_ok());
        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    #[tokio::test]
    async fn download_aborts_and_removes_staging_when_stream_exceeds_size_cap() {
        let directory = std::env::temp_dir().join(format!(
            "ssh-bounded-download-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        tokio::fs::create_dir(&directory).await.unwrap();
        let local = directory.join("download");
        let staged = staging_path(&local);
        tokio::fs::write(&local, b"original").await.unwrap();

        use std::sync::atomic::{AtomicUsize, Ordering};

        struct SliceSource {
            bytes: Vec<u8>,
            max_reply: usize,
            calls: AtomicUsize,
        }

        #[async_trait]
        impl DownloadSource for SliceSource {
            async fn read_chunk(&self, offset: u64, max_len: u32) -> Result<Vec<u8>, SshError> {
                self.calls.fetch_add(1, Ordering::Relaxed);
                let start = offset as usize;
                if start >= self.bytes.len() {
                    return Ok(Vec::new());
                }
                let take = (max_len as usize).min(self.max_reply);
                let end = (start + take).min(self.bytes.len());
                Ok(self.bytes[start..end].to_vec())
            }
        }

        // Early metadata-size rejection cleans up any pre-existing stale .part file.
        tokio::fs::write(&staged, b"stale-part").await.unwrap();
        let early_err = finish_download(
            Err(download_size_limit_error("/remote/too-big.bin", 2048, 1024)),
            &staged,
            &local,
        )
        .await
        .unwrap_err();
        assert_eq!(early_err.category(), "OutputLimit");
        assert!(!staged.exists());
        assert_eq!(tokio::fs::read(&local).await.unwrap(), b"original");

        // Malicious server reports a small size (or None) but streams past max_bytes.
        let mut target = File::create(&staged).await.unwrap();
        let oversized = Arc::new(SliceSource {
            bytes: vec![b'z'; 2048],
            max_reply: 512,
            calls: AtomicUsize::new(0),
        });
        let mut reporter = Reporter::new(None, Some(100));
        let cancel = CancelToken::new();

        let result = copy_download_bounded(
            oversized,
            &mut target,
            &staged,
            "/remote/huge.bin",
            Some(100),
            1024,
            512,
            &mut reporter,
            &cancel,
        )
        .await;
        drop(target);

        let error = finish_download(result, &staged, &local).await.unwrap_err();
        assert_eq!(error.category(), "OutputLimit");
        assert!(
            !staged.exists(),
            ".part staging file must be deleted on cap overflow"
        );
        assert_eq!(tokio::fs::read(&local).await.unwrap(), b"original");

        // Pipelined download with short server replies reassembles exact bytes without gaps.
        let pattern: Vec<u8> = (0..1024u32).map(|i| (i % 251) as u8).collect();
        let mut target = File::create(&staged).await.unwrap();
        let short_reply = Arc::new(SliceSource {
            bytes: pattern.clone(),
            max_reply: 137,
            calls: AtomicUsize::new(0),
        });
        let mut reporter = Reporter::new(None, Some(1024));
        let result = copy_download_bounded(
            Arc::clone(&short_reply),
            &mut target,
            &staged,
            "/remote/exact.bin",
            Some(1024),
            1024,
            512,
            &mut reporter,
            &cancel,
        )
        .await;
        drop(target);

        let written = finish_download(result, &staged, &local).await.unwrap();
        assert_eq!(written, 1024);
        assert!(!staged.exists());
        assert_eq!(tokio::fs::read(&local).await.unwrap(), pattern);
        // After the first short reply drops concurrency to 1, total READ calls stay linear
        // (initial small window + remaining sequential chunks + EOF) rather than 16x amplified.
        assert!(
            short_reply.calls.load(Ordering::Relaxed) <= 16,
            "short replies must not amplify READ requests: got {}",
            short_reply.calls.load(Ordering::Relaxed)
        );

        tokio::fs::remove_dir_all(directory).await.unwrap();
    }

    struct RecordingSink {
        reports: Mutex<Vec<(u64, Option<u64>)>>,
    }

    impl TransferProgress for RecordingSink {
        fn on_progress(&self, transferred: u64, total: Option<u64>) {
            self.reports
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push((transferred, total));
        }
    }

    #[test]
    fn file_urls_become_sandbox_paths() {
        assert_eq!(
            local_path("file:///data/user/0/app/files/notes.txt")
                .unwrap()
                .to_str(),
            Some("/data/user/0/app/files/notes.txt")
        );
        assert_eq!(
            local_path("file://localhost/var/tmp/a%20b.txt")
                .unwrap()
                .to_str(),
            Some("/var/tmp/a b.txt")
        );
        assert_eq!(
            local_path("/already/a/path").unwrap().to_str(),
            Some("/already/a/path")
        );
    }

    #[test]
    fn malformed_file_urls_are_local_io_errors() {
        for url in ["file:///tmp/%", "file:///tmp/%zz", "file:///tmp/%ff"] {
            let error = local_path(url).unwrap_err();

            assert_eq!(error.category(), "LocalIo", "{url}");
        }
    }

    #[test]
    fn progress_is_throttled_and_always_ends_with_the_total() {
        let sink = Arc::new(RecordingSink {
            reports: Mutex::new(Vec::new()),
        });
        let mut reporter = Reporter::new(Some(sink.clone()), Some(1_000));

        for step in 1..=100 {
            reporter.advance(step * 10);
        }
        reporter.finish(1_000);

        let reports = sink
            .reports
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        assert!(reports.len() <= 3, "throttling reported {reports:?}");
        assert_eq!(
            reports.first().map(|(transferred, _)| *transferred),
            Some(10)
        );
        assert_eq!(reports.last(), Some(&(1_000, Some(1_000))));
    }

    #[test]
    fn staging_keeps_the_original_extension_visible() {
        assert_eq!(
            staging_path(Path::new("/data/app/notes.txt"))
                .to_str()
                .unwrap(),
            "/data/app/notes.txt.part"
        );
    }
}
