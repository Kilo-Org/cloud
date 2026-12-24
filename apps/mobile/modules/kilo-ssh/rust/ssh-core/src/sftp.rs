//! SFTP: the remote file system reached over a session channel.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use russh_sftp::client::rawsession::Limits;
use russh_sftp::client::{Config, RawSftpSession};
use russh_sftp::extensions;
use russh_sftp::protocol::{FileAttributes, FileType, StatusCode};
use tokio::io::{AsyncRead, AsyncWrite};

use crate::error::{SshError, sftp_error};
use crate::runtime;
use crate::transfer::{self, TransferLimits};

/// Hard ceiling on entries returned by a single SFTP directory listing.
const MAX_LIST_ENTRIES: usize = 25_000;
/// Hard ceiling on a single entry name length in bytes.
const MAX_ENTRY_NAME_BYTES: usize = 4 * 1024;
/// Hard ceiling on cumulative entry name bytes across one directory listing.
const MAX_LIST_NAME_BYTES: usize = 4 * 1024 * 1024;
/// Hard ceiling on `readdir` round-trips per directory listing (guards against empty-batch loops).
const MAX_READDIR_BATCHES: usize = 10_000;
/// Framing headroom subtracted from `max_packet_len` when computing raw read/write chunk sizes.
const SFTP_PACKET_OVERHEAD: u64 = 64;

/// What a directory entry points at, taken from the server's `lstat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct Entry {
    pub name: String,
    pub kind: EntryKind,
    pub size: u64,
    /// Seconds since the Unix epoch, when the server reported a time.
    pub modified_unix: Option<u64>,
    /// POSIX mode bits, when the server reported them.
    pub permissions: Option<u32>,
}

/// Receives the byte count of a transfer while it runs.
///
/// The core calls it at most ten times a second, so an implementation may
/// forward every call to the platform event emitter.
#[uniffi::export(with_foreign)]
pub trait TransferProgress: Send + Sync {
    /// `total` is the expected size when the source reported one.
    fn on_progress(&self, transferred: u64, total: Option<u64>);
}

/// Stops a running transfer at its next chunk boundary.
#[derive(uniffi::Object)]
pub struct CancelToken {
    cancelled: AtomicBool,
}

#[uniffi::export]
impl CancelToken {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            cancelled: AtomicBool::new(false),
        })
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// A remote file system on one channel of a session.
#[derive(uniffi::Object)]
pub struct SftpClient {
    session: Arc<RawSftpSession>,
    limits: TransferLimits,
}

/// Initializes a raw SFTP session and negotiates `limits@openssh.com` if advertised.
pub(crate) async fn open_session<S>(stream: S) -> Result<SftpClient, SshError>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let cfg = Config::default();
    let default_read = cfg
        .max_packet_len
        .saturating_sub(SFTP_PACKET_OVERHEAD as u32)
        .max(1);
    let default_write = cfg.max_write_packet_len.max(1);
    let mut session = RawSftpSession::new_with_config(stream, cfg);
    let version = session.init().await.map_err(SshError::from)?;
    let mut limits = TransferLimits {
        read_len: default_read,
        write_len: default_write,
    };

    if version
        .extensions
        .get(extensions::LIMITS)
        .is_some_and(|v| v == "1")
    {
        let negotiated = Limits::from(session.limits().await.map_err(SshError::from)?);
        session.set_limits(negotiated);
        if let Some(read_len) = negotiated.read_len {
            let clamped = read_len.min(u32::MAX as u64) as u32;
            if clamped > 0 {
                limits.read_len = limits.read_len.min(clamped);
            }
        }
        if let Some(write_len) = negotiated.write_len {
            let clamped = write_len.min(u32::MAX as u64) as u32;
            if clamped > 0 {
                limits.write_len = limits.write_len.min(clamped);
            }
        }
        if let Some(packet_len) = negotiated.packet_len {
            let safe_payload = packet_len
                .saturating_sub(SFTP_PACKET_OVERHEAD)
                .min(u32::MAX as u64) as u32;
            if safe_payload > 0 {
                limits.read_len = limits.read_len.min(safe_payload);
                limits.write_len = limits.write_len.min(safe_payload);
            }
        }
    }

    Ok(SftpClient {
        session: Arc::new(session),
        limits,
    })
}

#[uniffi::export]
impl SftpClient {
    /// Lists a directory. `.` and `..` are not returned.
    pub async fn list(&self, path: String) -> Result<Vec<Entry>, SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            list_dir_bounded(
                session.as_ref(),
                &path,
                MAX_LIST_ENTRIES,
                MAX_ENTRY_NAME_BYTES,
                MAX_LIST_NAME_BYTES,
                MAX_READDIR_BATCHES,
            )
            .await
        })
        .await
    }

    /// Reads the attributes of `path` without following a final symlink.
    pub async fn stat(&self, path: String) -> Result<Entry, SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            let attributes = session
                .lstat(path.clone())
                .await
                .map_err(|error| sftp_error(&path, error))?
                .attrs;

            Ok(entry_from(&file_name(&path), &attributes))
        })
        .await
    }

    /// Resolves a server-side path, including symbolic links and `~`.
    pub async fn realpath(&self, path: String) -> Result<String, SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            let name = session
                .realpath(path.clone())
                .await
                .map_err(|error| sftp_error(&path, error))?;
            name.files
                .into_iter()
                .next()
                .map(|file| file.filename)
                .ok_or_else(|| SshError::Protocol {
                    message: format!("server returned no canonical path for {path}"),
                })
        })
        .await
    }

    pub async fn mkdir(&self, path: String) -> Result<(), SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            session
                .mkdir(path.clone(), FileAttributes::empty())
                .await
                .map_err(|error| sftp_error(&path, error))?;
            Ok(())
        })
        .await
    }

    pub async fn rename(&self, from: String, to: String) -> Result<(), SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            session
                .rename(from.clone(), to)
                .await
                .map_err(|error| sftp_error(&from, error))?;
            Ok(())
        })
        .await
    }

    pub async fn remove_file(&self, path: String) -> Result<(), SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            session
                .remove(path.clone())
                .await
                .map_err(|error| sftp_error(&path, error))?;
            Ok(())
        })
        .await
    }

    pub async fn remove_dir(&self, path: String) -> Result<(), SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move {
            session
                .rmdir(path.clone())
                .await
                .map_err(|error| sftp_error(&path, error))?;
            Ok(())
        })
        .await
    }

    /// Copies a remote file to `local_path`, a `file://` URL in the app
    /// sandbox. Returns the number of bytes written.
    ///
    /// The bytes go to `<local_path>.part` first, which is renamed into place
    /// on success and removed on failure or cancellation, so an interrupted
    /// download never leaves a truncated file at `local_path`.
    pub async fn download(
        &self,
        remote_path: String,
        local_path: String,
        progress: Option<Arc<dyn TransferProgress>>,
        cancel: Arc<CancelToken>,
    ) -> Result<u64, SshError> {
        let session = Arc::clone(&self.session);
        let limits = self.limits;
        runtime::run(async move {
            let local = transfer::local_path(&local_path)?;
            transfer::download(&session, limits, &remote_path, &local, progress, &cancel).await
        })
        .await
    }

    /// Copies `local_path`, a `file://` URL in the app sandbox, to the server.
    /// Returns the number of bytes read.
    ///
    /// The bytes go to `<remote_path>.part` first, which is renamed into place
    /// on success and removed on failure or cancellation, so an interrupted
    /// upload never leaves a truncated file at `remote_path`.
    pub async fn upload(
        &self,
        local_path: String,
        remote_path: String,
        progress: Option<Arc<dyn TransferProgress>>,
        cancel: Arc<CancelToken>,
    ) -> Result<u64, SshError> {
        let session = Arc::clone(&self.session);
        let limits = self.limits;
        runtime::run(async move {
            let local = transfer::local_path(&local_path)?;
            transfer::upload(&session, limits, &local, &remote_path, progress, &cancel).await
        })
        .await
    }

    /// Ends the SFTP subsystem channel. Other channels of the session stay up.
    /// Named `shutdown` because `close` collides with the `AutoCloseable.close`
    /// that uniffi generates for every exported object.
    pub async fn shutdown(&self) -> Result<(), SshError> {
        let session = Arc::clone(&self.session);
        runtime::run(async move { session.close_session().map_err(SshError::from) }).await
    }
}

enum ReaddirError {
    Eof,
    Other(SshError),
}

#[async_trait]
trait DirReader: Sync {
    async fn opendir(&self, path: &str) -> Result<String, SshError>;
    async fn readdir(
        &self,
        path: &str,
        handle: &str,
    ) -> Result<Vec<(String, FileAttributes)>, ReaddirError>;
    async fn close(&self, path: &str, handle: &str) -> Result<(), SshError>;
}

#[async_trait]
impl DirReader for RawSftpSession {
    async fn opendir(&self, path: &str) -> Result<String, SshError> {
        self.opendir(path.to_string())
            .await
            .map(|handle| handle.handle)
            .map_err(|error| sftp_error(path, error))
    }

    async fn readdir(
        &self,
        path: &str,
        handle: &str,
    ) -> Result<Vec<(String, FileAttributes)>, ReaddirError> {
        match self.readdir(handle).await {
            Ok(name) => Ok(name
                .files
                .into_iter()
                .map(|file| (file.filename, file.attrs))
                .collect()),
            Err(russh_sftp::client::error::Error::Status(status))
                if status.status_code == StatusCode::Eof =>
            {
                Err(ReaddirError::Eof)
            }
            Err(error) => Err(ReaddirError::Other(sftp_error(path, error))),
        }
    }

    async fn close(&self, path: &str, handle: &str) -> Result<(), SshError> {
        self.close(handle)
            .await
            .map(|_| ())
            .map_err(|error| sftp_error(path, error))
    }
}

async fn list_dir_bounded<D: DirReader>(
    reader: &D,
    path: &str,
    max_entries: usize,
    max_entry_name_bytes: usize,
    max_total_name_bytes: usize,
    max_batches: usize,
) -> Result<Vec<Entry>, SshError> {
    let handle = reader.opendir(path).await?;
    let result = async {
        let mut collected = Vec::new();
        let mut total_name_bytes = 0usize;
        let mut batches = 0usize;

        loop {
            batches += 1;
            if batches > max_batches {
                return Err(SshError::OutputLimit {
                    message: format!(
                        "directory listing for {path} exceeded {max_batches} readdir batches"
                    ),
                });
            }
            match reader.readdir(path, &handle).await {
                Ok(files) => {
                    for (name, attrs) in files {
                        if name == "." || name == ".." {
                            continue;
                        }
                        if collected.len() >= max_entries {
                            return Err(SshError::OutputLimit {
                                message: format!(
                                    "directory listing for {path} exceeded {max_entries} entries"
                                ),
                            });
                        }
                        let name_len = name.len();
                        if name_len > max_entry_name_bytes {
                            return Err(SshError::OutputLimit {
                                message: format!(
                                    "directory entry name in {path} exceeded {max_entry_name_bytes} bytes"
                                ),
                            });
                        }
                        total_name_bytes = total_name_bytes.saturating_add(name_len);
                        if total_name_bytes > max_total_name_bytes {
                            return Err(SshError::OutputLimit {
                                message: format!(
                                    "directory listing names for {path} exceeded {max_total_name_bytes} bytes"
                                ),
                            });
                        }
                        collected.push(entry_from(&name, &attrs));
                    }
                }
                Err(ReaddirError::Eof) => break,
                Err(ReaddirError::Other(error)) => return Err(error),
            }
        }

        Ok(collected)
    }
    .await;

    let close_result = reader.close(path, &handle).await;
    match result {
        Ok(entries) => {
            close_result?;
            Ok(entries)
        }
        Err(error) => {
            let _ = close_result;
            Err(error)
        }
    }
}

fn entry_from(name: &str, attributes: &FileAttributes) -> Entry {
    Entry {
        name: name.to_string(),
        kind: kind_of(attributes.file_type()),
        size: attributes.size.unwrap_or(0),
        modified_unix: attributes.mtime.map(u64::from),
        permissions: attributes.permissions,
    }
}

fn kind_of(file_type: FileType) -> EntryKind {
    match file_type {
        FileType::File => EntryKind::File,
        FileType::Dir => EntryKind::Directory,
        FileType::Symlink => EntryKind::Symlink,
        FileType::Other => EntryKind::Other,
    }
}

fn file_name(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');

    if trimmed.is_empty() {
        return path.to_string();
    }

    trimmed.rsplit('/').next().unwrap_or(trimmed).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_protocol_file_type_maps_to_a_kind() {
        assert_eq!(kind_of(FileType::File), EntryKind::File);
        assert_eq!(kind_of(FileType::Dir), EntryKind::Directory);
        assert_eq!(kind_of(FileType::Symlink), EntryKind::Symlink);
        assert_eq!(kind_of(FileType::Other), EntryKind::Other);
    }

    #[test]
    fn stat_names_use_the_last_path_segment() {
        assert_eq!(file_name("/home/user/notes.txt"), "notes.txt");
        assert_eq!(file_name("/home/user/notes.txt/"), "notes.txt");
        assert_eq!(file_name("/"), "/");
        assert_eq!(file_name("notes.txt"), "notes.txt");
    }

    #[test]
    fn cancel_tokens_start_and_stay_cancelled() {
        let token = CancelToken::new();

        assert!(!token.is_cancelled());
        token.cancel();
        assert!(token.is_cancelled());
    }

    enum FakeMode {
        Finite(Vec<Vec<String>>),
        InfiniteBatches(usize),
        InfiniteEmptyBatches,
    }

    struct FakeDirReader {
        mode: FakeMode,
        readdir_calls: std::sync::atomic::AtomicUsize,
        closed_handles: std::sync::Mutex<Vec<String>>,
    }

    impl FakeDirReader {
        fn new(mode: FakeMode) -> Self {
            Self {
                mode,
                readdir_calls: std::sync::atomic::AtomicUsize::new(0),
                closed_handles: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> usize {
            self.readdir_calls.load(Ordering::SeqCst)
        }

        fn closed(&self) -> Vec<String> {
            self.closed_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    #[async_trait]
    impl DirReader for FakeDirReader {
        async fn opendir(&self, _path: &str) -> Result<String, SshError> {
            Ok("dir-handle-1".to_string())
        }

        async fn readdir(
            &self,
            _path: &str,
            _handle: &str,
        ) -> Result<Vec<(String, FileAttributes)>, ReaddirError> {
            let call = self.readdir_calls.fetch_add(1, Ordering::SeqCst);
            match &self.mode {
                FakeMode::Finite(batches) => match batches.get(call) {
                    Some(names) => Ok(names
                        .iter()
                        .map(|name| (name.clone(), FileAttributes::empty()))
                        .collect()),
                    None => Err(ReaddirError::Eof),
                },
                FakeMode::InfiniteBatches(per_batch) => Ok((0..*per_batch)
                    .map(|index| (format!("f-{call}-{index}"), FileAttributes::empty()))
                    .collect()),
                FakeMode::InfiniteEmptyBatches => Ok(Vec::new()),
            }
        }

        async fn close(&self, _path: &str, handle: &str) -> Result<(), SshError> {
            self.closed_handles
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(handle.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn bounded_readdir_stops_immediately_without_eof_and_closes_handle() {
        let infinite = FakeDirReader::new(FakeMode::InfiniteBatches(2));
        let error = list_dir_bounded(&infinite, "/dir", 3, 64, 1024, 100)
            .await
            .unwrap_err();
        assert_eq!(error.category(), "OutputLimit");
        assert_eq!(infinite.calls(), 2);
        assert_eq!(infinite.closed(), vec!["dir-handle-1"]);
    }

    #[tokio::test]
    async fn bounded_readdir_aborts_infinite_empty_batches_and_closes_handle() {
        let empty = FakeDirReader::new(FakeMode::InfiniteEmptyBatches);
        let error = list_dir_bounded(&empty, "/dir", 100, 64, 1024, 5)
            .await
            .unwrap_err();
        assert_eq!(error.category(), "OutputLimit");
        assert_eq!(empty.calls(), 5);
        assert_eq!(empty.closed(), vec!["dir-handle-1"]);
    }

    #[tokio::test]
    async fn bounded_readdir_skips_dots_and_enforces_name_caps() {
        let finite = FakeDirReader::new(FakeMode::Finite(vec![
            vec![".".into(), "..".into(), "a".into()],
            vec!["bb".into(), "ccc".into()],
        ]));
        let entries = list_dir_bounded(&finite, "/dir", 3, 10, 6, 10)
            .await
            .unwrap();
        assert_eq!(
            entries.iter().map(|e| e.name.as_str()).collect::<Vec<_>>(),
            vec!["a", "bb", "ccc"]
        );
        assert_eq!(finite.closed(), vec!["dir-handle-1"]);

        let oversized_name = FakeDirReader::new(FakeMode::Finite(vec![vec!["01234567890".into()]]));
        let error = list_dir_bounded(&oversized_name, "/dir", 10, 10, 100, 10)
            .await
            .unwrap_err();
        assert_eq!(error.category(), "OutputLimit");
        assert_eq!(oversized_name.closed(), vec!["dir-handle-1"]);

        let oversized_total = FakeDirReader::new(FakeMode::Finite(vec![
            vec!["aaaa".into(), "bbbb".into()],
            vec!["cccc".into()],
        ]));
        let error = list_dir_bounded(&oversized_total, "/dir", 10, 10, 10, 10)
            .await
            .unwrap_err();
        assert_eq!(error.category(), "OutputLimit");
        assert_eq!(oversized_total.closed(), vec!["dir-handle-1"]);
    }
}
