//! Commit a completed download next to its temporary file. Only a path picked
//! in the single-file Save dialog may replace an existing regular file.

use std::io::{self, ErrorKind};
use std::path::Path;

use aws_sdk_s3::primitives::ByteStream;
use rustix::fd::OwnedFd;
use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, RenameFlags};
use rustix::io::Errno;
use tokio::io::AsyncWriteExt;

use crate::error::{Error, Result};

fn destination<'a>(local_path: &'a str, root: Option<&str>) -> io::Result<(OwnedFd, &'a str)> {
    let invalid = || io::Error::new(ErrorKind::InvalidInput, "Unsafe download path");
    let dir_flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let Some(root) = root else {
        let path = Path::new(local_path);
        if !path.is_absolute() || matches!(local_path.rsplit('/').next(), Some("" | "." | "..")) {
            return Err(invalid());
        }
        let parent = path.parent().ok_or_else(invalid)?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(invalid)?;
        return Ok((fs::open(parent, dir_flags, Mode::empty())?, name));
    };

    // Validate the entire object-derived suffix before creating any directories.
    // Path::components would silently normalize repeated separators and dots.
    if !Path::new(root).is_absolute()
        || local_path.split('/').any(|part| {
            matches!(part, "" | "." | "..")
                || part.contains(['\\', '\0'])
                || matches!(part.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        })
    {
        return Err(invalid());
    }

    // Resolve each component from an already-open directory, never by reopening
    // a checked path. Swapping a directory for a symlink cannot redirect a write.
    let mut parent = fs::open(root, dir_flags, Mode::empty())?;
    let mut parts = local_path.split('/');
    let name = parts.next_back().ok_or_else(invalid)?;
    for part in parts {
        match fs::mkdirat(&parent, part, Mode::RWXU) {
            Ok(()) | Err(Errno::EXIST) => {}
            Err(error) => return Err(error.into()),
        }
        parent = fs::openat(&parent, part, dir_flags, Mode::empty())?;
    }
    Ok((parent, name))
}

fn conflict(name: &str) -> io::Error {
    io::Error::new(
        ErrorKind::AlreadyExists,
        format!("“{name}” already exists. Choose another destination."),
    )
}

enum OnConflict {
    Replace(fs::Stat),
    KeepBoth,
    Fail,
}

fn numbered_name(name: &str, number: u32) -> String {
    let split = name.rfind('.').filter(|&i| i > 0).unwrap_or(name.len());
    let (stem, extension) = name.split_at(split);
    format!("{stem} ({number}){extension}")
}

pub(crate) struct Download {
    parent: OwnedFd,
    name: String,
    partial: String,
    file: tokio::fs::File,
    on_conflict: OnConflict,
}

fn original_file(parent: &OwnedFd, name: &str) -> io::Result<Option<fs::Stat>> {
    Ok(match fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Err(Errno::NOENT) => None,
        Ok(info) if FileType::from_raw_mode(info.st_mode) == FileType::RegularFile => Some(info),
        Ok(_) => return Err(conflict(name)),
        Err(error) => return Err(error.into()),
    })
}

// Include the parent identity even when the approved path did not exist.
fn snapshot(parent: &OwnedFd, file: Option<&fs::Stat>) -> io::Result<String> {
    let dir = fs::fstat(parent)?;
    let path = format!("{}:{}", dir.st_dev, dir.st_ino);
    Ok(match file {
        Some(f) => format!(
            "{path}:{}:{}:{}:{}:{}:{}:{}",
            f.st_dev, f.st_ino, f.st_size, f.st_mtime, f.st_mtime_nsec, f.st_ctime, f.st_ctime_nsec
        ),
        None => path,
    })
}

pub(crate) fn snapshot_target(local_path: &str) -> io::Result<String> {
    let (parent, name) = destination(local_path, None)?;
    snapshot(&parent, original_file(&parent, name)?.as_ref())
}

impl Download {
    pub(crate) fn start(local_path: &str, root: Option<&str>) -> io::Result<Self> {
        Self::start_checked(local_path, root, None)
    }

    pub(crate) fn start_checked(
        local_path: &str,
        root: Option<&str>,
        expected: Option<&str>,
    ) -> io::Result<Self> {
        let (parent, name) = destination(local_path, root)?;
        let original = original_file(&parent, name)?;
        if let Some(expected) = expected {
            if snapshot(&parent, original.as_ref())? != expected {
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    format!("“{name}” changed while queued. The local file was kept."),
                ));
            }
        }
        let on_conflict = if root.is_some() {
            OnConflict::KeepBoth
        } else if let Some(snapshot) = original {
            OnConflict::Replace(snapshot)
        } else {
            // A file appearing after the Save dialog was never approved for replacement.
            OnConflict::Fail
        };
        let partial = format!(".bucketdock-{}.part", uuid::Uuid::new_v4());
        let fd = fs::openat(
            &parent,
            partial.as_str(),
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?;
        Ok(Self {
            parent,
            name: name.into(),
            partial,
            file: tokio::fs::File::from_std(fd.into()),
            on_conflict,
        })
    }

    pub(crate) async fn write(
        mut self,
        mut stream: ByteStream,
        expected: u64,
        mut progress: impl FnMut(u64, u64),
    ) -> Result<(u64, Option<String>)> {
        let mut loaded = 0;
        let mut last_emit = 0;
        progress(0, expected);
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| Error::S3(e.to_string()))?;
            self.file.write_all(&chunk).await?;
            loaded += chunk.len() as u64;
            if loaded - last_emit >= 256 * 1024 {
                progress(loaded, expected);
                last_emit = loaded;
            }
        }
        if loaded != expected {
            return Err(Error::S3(
                "Downloaded size differs from Content-Length.".into(),
            ));
        }
        self.file.flush().await?;
        self.file.sync_all().await?;
        self.commit()?;
        // A collision can change the name, and the open directory can move.
        // Read the published path from the file without failing a completed
        // download if macOS cannot supply a path for Finder.
        #[cfg(target_os = "macos")]
        let saved_path = fs::getpath(&self.file)
            .ok()
            .and_then(|path| path.into_string().ok());
        #[cfg(not(target_os = "macos"))]
        let saved_path = None;
        Ok((loaded, saved_path))
    }

    fn commit(&mut self) -> io::Result<()> {
        let dir = &self.parent;
        let from = self.partial.as_str();
        if let OnConflict::Replace(original) = &self.on_conflict {
            // Serialize overlapping Save operations in this instance. Never
            // replace a different file or an edited copy of the original.
            static PUBLISH: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let _guard = PUBLISH
                .lock()
                .map_err(|_| io::Error::other("Could not save file"))?;
            let now = fs::statat(dir, self.name.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            if FileType::from_raw_mode(now.st_mode) != FileType::RegularFile
                || now.st_dev != original.st_dev
                || now.st_ino != original.st_ino
                || now.st_size != original.st_size
                || (now.st_mtime, now.st_mtime_nsec) != (original.st_mtime, original.st_mtime_nsec)
                || (now.st_ctime, now.st_ctime_nsec) != (original.st_ctime, original.st_ctime_nsec)
            {
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    format!(
                        "“{}” changed during download. The local file was kept.",
                        self.name
                    ),
                ));
            }
            fs::renameat(dir, from, dir, self.name.as_str())?;
        } else {
            // Every candidate, including a numbered copy, is published with
            // an atomic filesystem check for races and case/Unicode aliases.
            let mut candidate = self.name.clone();
            let mut next = 2;
            loop {
                match fs::renameat_with(dir, from, dir, candidate.as_str(), RenameFlags::NOREPLACE)
                {
                    Ok(()) => break,
                    Err(Errno::EXIST)
                        if matches!(self.on_conflict, OnConflict::KeepBoth) && next <= 10_000 =>
                    {
                        candidate = numbered_name(&self.name, next);
                        next += 1;
                    }
                    Err(Errno::EXIST) => return Err(conflict(&self.name)),
                    Err(error) => return Err(error.into()),
                }
            }
        }
        self.partial.clear();
        Ok(())
    }
}

impl Drop for Download {
    fn drop(&mut self) {
        // Also runs when the transfer's Tokio task is aborted mid-write.
        if !self.partial.is_empty() {
            let _ = fs::unlinkat(&self.parent, self.partial.as_str(), AtFlags::empty());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    use tempfile::tempdir;

    #[test]
    fn queued_save_refuses_new_or_edited_files() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("notes");
        let path = file.to_str().unwrap();
        let absent = snapshot_target(path).unwrap();
        fs::write(&file, "original").unwrap();
        assert!(Download::start_checked(path, None, Some(&absent)).is_err());
        let present = snapshot_target(path).unwrap();
        assert!(Download::start_checked(path, None, Some(&present)).is_ok());
        fs::write(&file, "new content").unwrap();
        assert!(Download::start_checked(path, None, Some(&present)).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), "new content");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn validates_paths_before_creating_any_directories() {
        let dir = tempdir().unwrap();
        for path in [
            "",
            "/absolute",
            "parent/../file",
            "parent/./file",
            "parent//file",
            "parent/",
            "parent/..",
            "parent/.",
            "a\\b",
            "C:/file",
            "nul\0byte",
        ] {
            assert!(
                Download::start(path, dir.path().to_str()).is_err(),
                "{path:?}"
            );
        }
        assert!(Download::start("relative", None).is_err());
        assert!(Download::start("relative", Some("relative")).is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn keeps_distinct_selected_folder_roots() {
        let dir = tempdir().unwrap();
        for folder in ["site-a", "site-b"] {
            let relative = format!("{folder}/docs/index.html");
            let mut events = Vec::new();
            let (bytes, _) = Download::start(&relative, dir.path().to_str())
                .unwrap()
                .write(ByteStream::from_static(b"content"), 7, |n, total| {
                    events.push((n, total))
                })
                .await
                .unwrap();
            assert_eq!(bytes, 7);
            assert_eq!(events, vec![(0, 7)]);
            let target = dir.path().join(folder).join("docs/index.html");
            assert_eq!(fs::read(target).unwrap(), b"content");
        }
    }

    #[tokio::test]
    async fn single_save_replaces_only_after_complete_body() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("report.txt");
        fs::write(&destination, b"prior").unwrap();
        let path = destination.to_str().unwrap();
        let interrupted = Download::start(path, None)
            .unwrap()
            .write(ByteStream::from_static(b"truncated"), 99, |_, _| {})
            .await;
        assert!(interrupted.is_err());
        assert_eq!(fs::read(&destination).unwrap(), b"prior");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        let (_, saved_path) = Download::start(path, None)
            .unwrap()
            .write(ByteStream::from_static(b"replacement"), 11, |_, _| {})
            .await
            .unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(
            Path::new(saved_path.as_ref().unwrap()),
            destination.canonicalize().unwrap()
        );
        assert_eq!(fs::read(&destination).unwrap(), b"replacement");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn abort_removes_partial_and_leaves_existing_file_alone() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("report.txt");
        fs::write(&destination, b"prior").unwrap();
        let mut download = Download::start(destination.to_str().unwrap(), None).unwrap();
        let (ready, wait) = tokio::sync::oneshot::channel();
        let handle = tokio::spawn(async move {
            download.file.write_all(b"partial").await.unwrap();
            ready.send(()).unwrap();
            std::future::pending::<()>().await;
        });
        wait.await.unwrap();
        handle.abort();
        assert!(handle.await.unwrap_err().is_cancelled());
        assert_eq!(fs::read(&destination).unwrap(), b"prior");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn bulk_keeps_both_for_existing_and_concurrent_files() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_str();
        let first = Download::start("photo.jpg", root).unwrap();
        let second = Download::start("photo.jpg", root).unwrap();
        first
            .write(ByteStream::from_static(b"first"), 5, |_, _| {})
            .await
            .unwrap();
        let (_, saved_path) = second
            .write(ByteStream::from_static(b"second"), 6, |_, _| {})
            .await
            .unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(
            Path::new(saved_path.as_ref().unwrap()),
            dir.path().canonicalize().unwrap().join("photo (2).jpg")
        );
        Download::start("photo.jpg", root)
            .unwrap()
            .write(ByteStream::from_static(b"third"), 5, |_, _| {})
            .await
            .unwrap();
        assert_eq!(fs::read(dir.path().join("photo.jpg")).unwrap(), b"first");
        assert_eq!(
            fs::read(dir.path().join("photo (2).jpg")).unwrap(),
            b"second"
        );
        assert_eq!(
            fs::read(dir.path().join("photo (3).jpg")).unwrap(),
            b"third"
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn numbering_preserves_dotfiles_and_extensions() {
        assert_eq!(numbered_name(".env", 2), ".env (2)");
        assert_eq!(numbered_name("archive.tar.gz", 3), "archive.tar (3).gz");
        assert_eq!(numbered_name("фото", 4), "фото (4)");
    }

    #[tokio::test]
    async fn single_save_never_replaces_a_file_appearing_mid_transfer() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("report.txt");
        let pending = Download::start(target.to_str().unwrap(), None).unwrap();
        fs::write(&target, b"new local file").unwrap();
        let result = pending
            .write(ByteStream::from_static(b"second"), 6, |_, _| {})
            .await;
        assert!(result.is_err());
        assert_eq!(fs::read(target).unwrap(), b"new local file");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn single_save_rechecks_existing_destination_before_replacement() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("draft.txt");
        for replace in [false, true] {
            fs::write(&target, b"old draft").unwrap();
            let pending = Download::start(target.to_str().unwrap(), None).unwrap();
            if replace {
                fs::rename(&target, dir.path().join("backup")).unwrap();
            }
            fs::write(&target, b"latest draft").unwrap();
            let result = pending
                .write(ByteStream::from_static(b"remote"), 6, |_, _| {})
                .await;
            assert!(result.is_err());
            assert_eq!(fs::read(&target).unwrap(), b"latest draft");
            assert!(fs::read_dir(dir.path()).unwrap().all(|e| !e
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".part")));
        }
    }

    #[tokio::test]
    async fn case_aliases_follow_the_destination_filesystem() {
        let dir = tempdir().unwrap();
        let uppercase = dir.path().join("PHOTO.JPG");
        let pending = Download::start("PHOTO.JPG", dir.path().to_str()).unwrap();
        let lowercase = dir.path().join("photo.jpg");
        fs::write(&lowercase, b"first").unwrap();
        let aliases = uppercase.exists();
        pending
            .write(ByteStream::from_static(b"second"), 6, |_, _| {})
            .await
            .unwrap();
        let saved = if aliases {
            dir.path().join("PHOTO (2).JPG")
        } else {
            uppercase
        };
        assert_eq!(fs::read(saved).unwrap(), b"second");
        assert_eq!(fs::read(lowercase).unwrap(), b"first");
    }

    #[tokio::test]
    async fn refuses_symlinks_and_pins_parent_during_write() {
        let dir = tempdir().unwrap();
        let other = tempdir().unwrap();
        let root = dir.path().to_str();
        symlink(other.path(), dir.path().join("link")).unwrap();
        assert!(Download::start("link/file", root).is_err());
        assert!(Download::start("link", root).is_err());
        assert!(Download::start(dir.path().join("link").to_str().unwrap(), None).is_err());

        let pending = Download::start("local/file", root).unwrap();
        fs::rename(dir.path().join("local"), dir.path().join("original")).unwrap();
        symlink(other.path(), dir.path().join("local")).unwrap();
        let (_, saved_path) = pending
            .write(ByteStream::from_static(b"file"), 4, |_, _| {})
            .await
            .unwrap();
        #[cfg(target_os = "macos")]
        assert_eq!(
            Path::new(saved_path.as_ref().unwrap()),
            dir.path().canonicalize().unwrap().join("original/file")
        );
        assert_eq!(fs::read(dir.path().join("original/file")).unwrap(), b"file");
        assert_eq!(fs::read_dir(other.path()).unwrap().count(), 0);
    }
}
