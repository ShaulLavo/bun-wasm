//! WASI `bun_libarchive` extraction backend using pure-Rust `flate2` + `tar`.
//!
//! Replaces C `libarchive` on `wasm32-wasip1` while reusing `bun_libarchive`'s own
//! path normalization, directory-mode calculation, and deferred-symlink safety checks.

use std::io::{Cursor, Read};

use bun_core::ZBox;
use bun_libarchive::{
    DeferredSymlink, Error as ArchiveError, ExtractOptions, create_deferred_symlinks,
    directory_mode, first_path_component, is_symlink_target_safe, normalize_npm_entry_path,
};
use bun_paths::path_buffer_pool;
use bun_sys::{self, Dir, Fd, O};
use flate2::read::MultiGzDecoder;
use tar::{Archive, EntryType};

type FirstDirnameCb<'a> = Option<&'a mut dyn FnMut(&[u8])>;

#[unsafe(no_mangle)]
pub fn __bun_wasi_extract_to_dir(
    file_buffer: &[u8],
    dir: Fd,
    options: ExtractOptions,
    on_first_dirname: FirstDirnameCb<'_>,
) -> bun_libarchive::Result<u32> {
    if is_gzip(file_buffer) {
        let decoder = MultiGzDecoder::new(Cursor::new(file_buffer));
        extract_reader(decoder, dir, options, on_first_dirname)
    } else {
        extract_reader(Cursor::new(file_buffer), dir, options, on_first_dirname)
    }
}

fn is_gzip(bytes: &[u8]) -> bool {
    bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b
}

fn extract_reader<R: Read>(
    reader: R,
    dir_fd: Fd,
    options: ExtractOptions,
    mut on_first_dirname: FirstDirnameCb<'_>,
) -> bun_libarchive::Result<u32> {
    let mut archive = Archive::new(reader);
    let entries = archive.entries().map_err(|_| ArchiveError::Fail)?;

    let mut count: u32 = 0;
    let mut deferred_symlinks: Vec<DeferredSymlink> = Vec::new();
    let mut norm_buf = path_buffer_pool::get();
    let mut join_buf: Option<bun_paths::path_buffer_pool::Guard> = None;
    let mut io_buf = vec![0u8; 64 * 1024];
    let dest_dir = Dir::borrow(&dir_fd);

    for entry_res in entries {
        let mut entry = entry_res.map_err(|_| ArchiveError::Fail)?;
        let entry_type = entry.header().entry_type();
        let mode = entry.header().mode().unwrap_or(0o644);
        let raw_path = entry.path_bytes().into_owned();
        if raw_path.contains(&0) {
            continue;
        }
        if let Some(cb) = on_first_dirname.as_deref_mut() {
            let first = first_path_component(&raw_path);
            if !first.is_empty() {
                cb(first);
            }
        }
        let Some(rel_path) = strip_depth(&raw_path, options.depth_to_skip) else {
            continue;
        };
        let Some(clean_path) = normalize_entry_path(rel_path, options.npm, &mut norm_buf) else {
            continue;
        };
        match entry_type {
            EntryType::Directory => {
                let dir_mode = directory_mode(mode as bun_sys::Mode);
                create_dirs(dest_dir, clean_path, dir_mode)?;
            }
            EntryType::Regular | EntryType::Continuous => {
                write_regular_file(dest_dir, clean_path, mode, &mut entry, &mut io_buf)?;
                count += 1;
            }
            EntryType::Symlink if !options.skip_symlinks => {
                let Some(link_target) = entry.link_name_bytes().map(|c| c.into_owned()) else {
                    continue;
                };
                if link_target.contains(&0) {
                    continue;
                }
                let link_z = ZBox::from_bytes(&link_target);
                if is_symlink_target_safe(clean_path, &link_z, &mut join_buf) {
                    deferred_symlinks.push(DeferredSymlink::new(clean_path, &link_target));
                }
            }
            _ => {}
        }
    }

    if !deferred_symlinks.is_empty() {
        let _ = create_deferred_symlinks(dir_fd, &deferred_symlinks, options.log);
    }
    Ok(count)
}

fn strip_depth(path: &[u8], depth: usize) -> Option<&[u8]> {
    let mut rest = path;
    for _ in 0..depth {
        while let Some(stripped) = rest.strip_prefix(b"/") {
            rest = stripped;
        }
        if rest.is_empty() {
            return None;
        }
        let sep = rest.iter().position(|&b| b == b'/')?;
        rest = &rest[sep + 1..];
    }
    while let Some(stripped) = rest.strip_prefix(b"/") {
        rest = stripped;
    }
    (!rest.is_empty()).then_some(rest)
}

fn normalize_entry_path<'a>(
    raw: &[u8],
    npm: bool,
    buf: &'a mut bun_paths::PathBuffer,
) -> Option<&'a [u8]> {
    let len = if npm {
        let normalized = normalize_npm_entry_path(raw, &mut buf[..]);
        if normalized.is_empty()
            || normalized == b"."
            || normalized == b".."
            || normalized.starts_with(b"/")
            || normalized.starts_with(b"../")
        {
            return None;
        }
        normalized.len()
    } else {
        let candidate = bun_paths::resolve_path::normalize_buf_t::<u8, bun_paths::platform::Posix>(
            raw,
            &mut buf[..],
        );
        if candidate.is_empty()
            || candidate == b"."
            || candidate == b".."
            || candidate.starts_with(b"/")
            || candidate.starts_with(b"../")
        {
            return None;
        }
        candidate.len()
    };
    if len == 0 || len >= buf.len() {
        return None;
    }
    Some(&buf[..len])
}

fn create_dirs(dest: &Dir, path: &[u8], _mode: bun_sys::Mode) -> bun_libarchive::Result<()> {
    let _ = bun_sys::MakePath::make_path::<u8>(dest, path);
    Ok(())
}

fn write_regular_file<R: Read>(
    dest: &Dir,
    rel_path: &[u8],
    mode: u32,
    entry: &mut tar::Entry<'_, R>,
    io_buf: &mut [u8],
) -> bun_libarchive::Result<()> {
    if let Some(sep) = rel_path.iter().rposition(|&b| b == b'/') {
        let parent = &rel_path[..sep];
        if !parent.is_empty() {
            let _ = bun_sys::MakePath::make_path::<u8>(dest, parent);
        }
    }
    let perm: bun_sys::Mode = if (mode & 0o111) != 0 { 0o755 } else { 0o644 };
    let flags = O::WRONLY | O::CREAT | O::TRUNC | O::NOFOLLOW;
    let fd = match bun_sys::openat_a(dest.fd(), rel_path, flags, perm) {
        Ok(fd) => fd,
        Err(_) => {
            let rel_z = ZBox::from_bytes(rel_path);
            let _ = bun_sys::unlinkat(dest, &rel_z);
            bun_sys::openat_a(dest.fd(), rel_path, flags, perm).map_err(|_| ArchiveError::Fail)?
        }
    };
    let _close = bun_sys::CloseOnDrop::new(fd);
    loop {
        let n = entry.read(io_buf).map_err(|_| ArchiveError::Fail)?;
        if n == 0 {
            break;
        }
        write_all_fd(fd, &io_buf[..n])?;
    }
    Ok(())
}

fn write_all_fd(fd: Fd, mut slice: &[u8]) -> bun_libarchive::Result<()> {
    while !slice.is_empty() {
        match bun_sys::write(fd, slice) {
            Ok(0) => return Err(ArchiveError::Fail),
            Ok(written) => slice = &slice[written..],
            Err(_) => return Err(ArchiveError::Fail),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;
    use std::os::fd::AsRawFd;

    fn build_tgz(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut tar_bytes = Vec::new();
        for (path, body, mode) in entries {
            let mut header = [0u8; 512];
            header[..path.len()].copy_from_slice(path.as_bytes());
            let mode_str = format!("{mode:07o}\0");
            header[100..108].copy_from_slice(mode_str.as_bytes());
            header[108..116].copy_from_slice(b"0000000\0");
            header[116..124].copy_from_slice(b"0000000\0");
            let size_str = format!("{:011o}\0", body.len());
            header[124..136].copy_from_slice(size_str.as_bytes());
            header[136..148].copy_from_slice(b"00000000000\0");
            header[148..156].copy_from_slice(b"        ");
            header[156] = b'0';
            header[257..263].copy_from_slice(b"ustar\0");
            header[263..265].copy_from_slice(b"00");
            let cksum: u32 = header.iter().map(|&b| u32::from(b)).sum();
            let cksum_str = format!("{cksum:06o}\0 ");
            header[148..156].copy_from_slice(cksum_str.as_bytes());
            tar_bytes.extend_from_slice(&header);
            tar_bytes.extend_from_slice(body);
            let pad = (512 - (body.len() % 512)) % 512;
            tar_bytes.resize(tar_bytes.len() + pad, 0);
        }
        tar_bytes.resize(tar_bytes.len() + 1024, 0);
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        gz.write_all(&tar_bytes).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn extracts_gzip_npm_tarball_with_strip_and_rejects_traversal() {
        let archive = build_tgz(&[
            (
                "package/package.json",
                br#"{"name":"demo","version":"1.0.0"}"#,
                0o644,
            ),
            (
                "package/bin/cli.js",
                b"#!/usr/bin/env bun\nconsole.log(1);\n",
                0o755,
            ),
            ("package/../escaped.txt", b"nope", 0o644),
        ]);
        let dir = std::env::temp_dir().join(format!(
            "bunwasm-pm-archive-test-{}",
            bun_core::time::nano_timestamp()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = std::fs::File::open(&dir).unwrap();
        let mut first = Vec::new();
        let mut cb = |name: &[u8]| first = name.to_vec();
        let extracted = __bun_wasi_extract_to_dir(
            &archive,
            Fd::from_native(file.as_raw_fd()),
            ExtractOptions {
                depth_to_skip: 1,
                npm: true,
                skip_symlinks: false,
                close_handles: false,
                log: false,
            },
            Some(&mut cb),
        )
        .unwrap();
        assert_eq!(extracted, 2);
        assert_eq!(first, b"package");
        assert_eq!(
            std::fs::read_to_string(dir.join("package.json")).unwrap(),
            r#"{"name":"demo","version":"1.0.0"}"#
        );
        assert!(dir.join("bin/cli.js").is_file());
        assert!(!dir.parent().unwrap().join("escaped.txt").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_depth_and_normalization_reject_escape_paths() {
        assert_eq!(
            strip_depth(b"package/lib/index.js", 1),
            Some(&b"lib/index.js"[..])
        );
        assert_eq!(strip_depth(b"package/", 1), None);
        let mut buf = path_buffer_pool::get();
        assert_eq!(normalize_entry_path(b"../evil", true, &mut buf), None);
        assert_eq!(normalize_entry_path(b"a/../../evil", true, &mut buf), None);
        assert_eq!(
            normalize_entry_path(b"/etc/passwd", false, &mut buf),
            Some(&b"etc/passwd"[..])
        );
        assert_eq!(
            normalize_entry_path(b"/etc/passwd", true, &mut buf),
            Some(&b"etc/passwd"[..])
        );
        assert_eq!(
            normalize_entry_path(b"a/./b.js", true, &mut buf),
            Some(&b"a/b.js"[..])
        );
    }
}
