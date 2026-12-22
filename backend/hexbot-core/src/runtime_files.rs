//! Native file callbacks anchor every operation to a directory handle. A later
//! parent symlink must not redirect an already checked destination.
use crate::{Error, Result};
use std::{
    ffi::CString,
    fs::File,
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::MetadataExt},
    },
    path::{Component, Path},
};

pub(super) struct FileAccess {
    directory: File,
    name: CString,
}
fn c_name(name: &std::ffi::OsStr) -> Result<CString> {
    CString::new(name.as_bytes()).map_err(|_| Error::new(4202, "invalid file path"))
}
fn opened(fd: i32) -> Result<File> {
    if fd < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    // SAFETY: successful open/openat returned a fresh owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}
impl FileAccess {
    pub(super) fn open(path: &Path, create: bool) -> Result<Self> {
        Self::open_with_mode(path, create, 0o755)
    }
    pub(super) fn pi_open(path: &Path, create: bool) -> Result<Self> {
        Self::open_with_mode(path, create, 0o777)
    }
    fn open_with_mode(path: &Path, create: bool, mode: libc::mode_t) -> Result<Self> {
        if !path.is_absolute() {
            return Err(Error::new(4202, "file path must be absolute"));
        }
        let parent = path
            .parent()
            .ok_or_else(|| Error::new(4202, "invalid file parent"))?;
        let name = c_name(
            path.file_name()
                .ok_or_else(|| Error::new(4202, "invalid file name"))?,
        )?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let mut directory = opened(unsafe { libc::open(c"/".as_ptr(), flags) })?;
        for component in parent.components() {
            let Component::Normal(component) = component else {
                if component == Component::RootDir {
                    continue;
                }
                return Err(Error::new(4202, "file parent must be resolved"));
            };
            let name = c_name(component)?;
            let mut fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
            if fd < 0
                && create
                && std::io::Error::last_os_error().kind() == std::io::ErrorKind::NotFound
            {
                let created = unsafe { libc::mkdirat(directory.as_raw_fd(), name.as_ptr(), mode) };
                if created < 0
                    && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists
                {
                    return Err(std::io::Error::last_os_error().into());
                }
                fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
            }
            directory = opened(fd)?;
        }
        Ok(Self { directory, name })
    }
    /// Keep walking from the verified share root, including for nested files.
    /// Never reopen a checked parent by its path.
    pub(super) fn child(&self, path: &Path, listing: bool) -> Result<Self> {
        if path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(Error::new(
                4302,
                "Use a relative path inside the shared folder.",
            ));
        }
        let parent = if listing {
            path
        } else {
            path.parent()
                .ok_or_else(|| Error::new(4202, "Choose a file."))?
        };
        let mut directory = self.directory.try_clone()?;
        for part in parent.components() {
            let name = c_name(part.as_os_str())?;
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            directory =
                opened(unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) })?;
        }
        let name = if listing {
            self.name.clone()
        } else {
            c_name(
                path.file_name()
                    .ok_or_else(|| Error::new(4202, "Choose a file."))?,
            )?
        };
        Ok(Self { directory, name })
    }

    pub(super) fn entries(&self, folders_only: bool) -> Result<Vec<String>> {
        use std::os::fd::IntoRawFd;
        // fdopendir takes ownership on success. The directory being listed
        // was opened from the pinned root with O_NOFOLLOW at every step.
        let fd = self.directory.try_clone()?.into_raw_fd();
        let stream = unsafe { libc::fdopendir(fd) };
        if stream.is_null() {
            let err = std::io::Error::last_os_error();
            unsafe { libc::close(fd) };
            return Err(err.into());
        }
        let mut names = Vec::new();
        while names.len() < 1000 {
            let entry = unsafe { libc::readdir(stream) };
            if entry.is_null() {
                break;
            }
            let name = unsafe { std::ffi::CStr::from_ptr((*entry).d_name.as_ptr()) };
            let Ok(label) = name.to_str() else { continue };
            if matches!(label, "." | "..") || (folders_only && label.starts_with('.')) {
                continue;
            }
            let mut st = std::mem::MaybeUninit::<libc::stat>::uninit();
            if unsafe {
                libc::fstatat(
                    fd,
                    name.as_ptr(),
                    st.as_mut_ptr(),
                    libc::AT_SYMLINK_NOFOLLOW,
                )
            } != 0
            {
                continue;
            }
            let st = unsafe { st.assume_init() };
            match st.st_mode & libc::S_IFMT {
                libc::S_IFDIR => names.push(format!("{label}/")),
                libc::S_IFREG if !folders_only && st.st_nlink == 1 => names.push(label.to_owned()),
                _ => {}
            }
        }
        unsafe { libc::closedir(stream) };
        names.sort();
        Ok(names)
    }

    pub(super) fn shared_text(&self) -> Result<String> {
        let file = self.open_regular()?;
        if file.metadata()?.nlink() != 1 {
            return Err(Error::new(
                4302,
                "Linked files cannot be read from a shared folder.",
            ));
        }
        let mut bytes = Vec::new();
        file.take(256 * 1024 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > 256 * 1024 {
            return Err(Error::new(4202, "File exceeds the read limit."));
        }
        String::from_utf8(bytes).map_err(|_| Error::new(4202, "Choose a UTF-8 text file."))
    }
    pub(super) fn parent_identity(&self) -> Result<[String; 2]> {
        let metadata = self.directory.metadata()?;
        Ok([metadata.dev().to_string(), metadata.ino().to_string()])
    }
    pub(super) fn check_parent(&self, expected: &[String; 2]) -> Result<()> {
        if &self.parent_identity()? != expected {
            return Err(Error::new(4302, "The file's folder changed. Try again."));
        }
        Ok(())
    }
    fn pi_mode(&self, read: bool, create: bool) -> Result<Option<libc::mode_t>> {
        let mut info = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe {
            libc::fstatat(
                self.directory.as_raw_fd(),
                self.name.as_ptr(),
                info.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } < 0
        {
            let error = std::io::Error::last_os_error();
            if create && error.kind() == std::io::ErrorKind::NotFound {
                return Ok(None);
            }
            return Err(error.into());
        }
        // SAFETY: successful fstatat initialized info.
        let mode = unsafe { info.assume_init() }.st_mode;
        if mode & libc::S_IFMT != libc::S_IFREG {
            return Err(Error::new(4202, "path is not a regular file"));
        }
        let access = libc::W_OK | if read { libc::R_OK } else { 0 };
        if unsafe {
            libc::faccessat(
                self.directory.as_raw_fd(),
                self.name.as_ptr(),
                access,
                libc::AT_EACCESS | libc::AT_SYMLINK_NOFOLLOW,
            )
        } < 0
        {
            let error = std::io::Error::last_os_error();
            return Err(Error::new(
                4202,
                format!(
                    "{}: {error}",
                    if error.kind() == std::io::ErrorKind::PermissionDenied {
                        "EACCES"
                    } else {
                        "File access failed"
                    }
                ),
            ));
        }
        Ok(Some(mode & 0o777))
    }
    pub(super) fn pi_read(&self, limit: usize) -> Result<Vec<u8>> {
        self.pi_mode(true, false)?;
        let file = self.open_regular()?;
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > limit {
            return Err(Error::new(
                4202,
                "Restricted write/edit exceeds the 1 MiB transport limit (about 767 KiB of file data). Use a command for larger files.",
            ));
        }
        Ok(bytes)
    }
    /// `create` refuses a file that is already there.
    pub(super) fn pi_write(&self, bytes: &[u8], create: bool) -> Result<()> {
        if !create {
            return self.replace(bytes, self.pi_mode(false, true)?);
        }
        if self.create_new(bytes, 0o600)? {
            return Ok(());
        }
        Err(Error::new(
            4209,
            "The file changed after it was reviewed. Try again.",
        ))
    }
    pub(super) fn open_regular(&self) -> Result<File> {
        let file = opened(unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                self.name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            )
        })?;
        if !file.metadata()?.is_file() {
            return Err(Error::new(4202, "path is not a regular file"));
        }
        Ok(file)
    }
    pub(super) fn read(&self) -> Result<String> {
        let file = self.open_regular()?;
        let mut bytes = Vec::new();
        file.take(256 * 1024 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > 256 * 1024 {
            return Err(Error::new(4202, "file exceeds the read limit"));
        }
        String::from_utf8(bytes).map_err(|_| Error::new(4202, "file is not UTF-8 text"))
    }
    pub(super) fn write(&self, bytes: &[u8]) -> Result<()> {
        self.replace(bytes, None)
    }
    /// Writes a file that is new, and says false when its name is taken:
    /// by a file, a folder, or a link, which is never followed.
    pub(super) fn create_new(&self, bytes: &[u8], mode: libc::c_uint) -> Result<bool> {
        let fd = unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                self.name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                mode,
            )
        };
        if fd < 0 {
            let error = std::io::Error::last_os_error();
            return match error.kind() {
                std::io::ErrorKind::AlreadyExists => Ok(false),
                _ => Err(error.into()),
            };
        }
        let mut file = opened(fd)?;
        if let Err(error) = file.write_all(bytes) {
            unsafe {
                libc::unlinkat(self.directory.as_raw_fd(), self.name.as_ptr(), 0);
            }
            return Err(error.into());
        }
        Ok(true)
    }
    /// Replaces the file and keeps the permission bits it had.
    pub(super) fn write_keeping_mode(&self, bytes: &[u8], mode: libc::mode_t) -> Result<()> {
        self.replace(bytes, Some(mode))
    }
    fn replace(&self, bytes: &[u8], mode: Option<libc::mode_t>) -> Result<()> {
        let temporary = CString::new(format!(".hexbot-{}.tmp", crate::common::id()))
            .expect("generated file name");
        let mut file = opened(unsafe {
            libc::openat(
                self.directory.as_raw_fd(),
                temporary.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600,
            )
        })?;
        let result = (|| -> Result<()> {
            file.write_all(bytes)?;
            if let Some(mode) = mode
                && unsafe { libc::fchmod(file.as_raw_fd(), mode) } < 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            file.sync_all()?;
            if unsafe {
                libc::renameat(
                    self.directory.as_raw_fd(),
                    temporary.as_ptr(),
                    self.directory.as_raw_fd(),
                    self.name.as_ptr(),
                )
            } < 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            self.directory.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            unsafe {
                libc::unlinkat(self.directory.as_raw_fd(), temporary.as_ptr(), 0);
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn atomic_file_callback_preserves_other_hardlink_names_even_after_open() {
        for late in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let source = root.join("native-current.json");
            let output = root.join("artifact");
            std::fs::write(&source, "keep").unwrap();
            if !late {
                std::fs::hard_link(&source, &output).unwrap();
            }
            let access = FileAccess::open(&output, true).unwrap();
            if late {
                std::fs::hard_link(&source, &output).unwrap();
            }
            access.write(b"ordinary output").unwrap();
            assert_eq!(std::fs::read_to_string(&source).unwrap(), "keep");
            assert_eq!(access.read().unwrap(), "ordinary output");
        }
    }
    #[test]
    fn parent_swap_cannot_redirect_an_open_file_callback() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let parent = root.join("output");
        let moved = root.join("moved");
        let managed = root.join("managed");
        std::fs::create_dir(&parent).unwrap();
        std::fs::create_dir(&managed).unwrap();
        std::fs::write(managed.join("hexbot.exe"), "keep").unwrap();
        let access = FileAccess::open(&parent.join("hexbot.exe"), true).unwrap();
        std::fs::rename(&parent, &moved).unwrap();
        std::os::unix::fs::symlink(&managed, &parent).unwrap();
        access.write(b"safe output").unwrap();
        assert_eq!(
            std::fs::read_to_string(managed.join("hexbot.exe")).unwrap(),
            "keep"
        );
        assert_eq!(
            std::fs::read_to_string(moved.join("hexbot.exe")).unwrap(),
            "safe output"
        );
        assert!(FileAccess::open(&parent.join("hexbot.exe"), true).is_err());
    }
    #[test]
    fn pi_parent_handles_and_atomic_replacement_preserve_other_names() {
        for late in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let parent = root.join("output");
            let source = root.join("managed");
            std::fs::create_dir(&parent).unwrap();
            std::fs::write(&source, "keep").unwrap();
            let target = parent.join("file");
            if !late {
                std::fs::hard_link(&source, &target).unwrap();
            }
            let access = FileAccess::pi_open(&target, true).unwrap();
            if late {
                std::fs::hard_link(&source, &target).unwrap();
            }
            std::fs::rename(&parent, root.join("moved")).unwrap();
            std::fs::create_dir(&parent).unwrap();
            std::fs::write(&target, "replacement").unwrap();
            access.pi_write(b"changed", false).unwrap();
            assert_eq!(std::fs::read_to_string(&source).unwrap(), "keep");
            assert_eq!(std::fs::read_to_string(&target).unwrap(), "replacement");
            assert_eq!(
                std::fs::read_to_string(root.join("moved/file")).unwrap(),
                "changed"
            );
        }
    }
    #[test]
    fn pi_failed_rename_removes_its_temporary_entry() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let target = root.join("file");
        let access = FileAccess::pi_open(&target, true).unwrap();
        // Simulate a directory arriving after the regular-leaf check, at rename.
        std::fs::create_dir(&target).unwrap();
        assert!(access.replace(b"changed", None).is_err());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        assert!(target.is_dir());
    }
    #[test]
    fn native_callback_permissions_and_utf8_limit_remain_unchanged() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let path = root.join("file");
        std::fs::write(&path, "keep").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
        let access = FileAccess::open(&path, false).unwrap();
        access.write(b"native").unwrap();
        assert_eq!(access.read().unwrap(), "native");
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o077, 0);
        access.write(&[0xff]).unwrap();
        assert!(access.read().unwrap_err().message.contains("UTF-8"));
        access.write(&vec![b'x'; 256 * 1024 + 1]).unwrap();
        assert!(access.read().unwrap_err().message.contains("read limit"));
    }
}
