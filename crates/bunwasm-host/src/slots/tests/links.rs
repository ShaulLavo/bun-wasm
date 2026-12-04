//! Symlinks resolve in the guest namespace: absolute targets begin at guest `/`, and no link
//! or `..` reaches a host path outside the preopens (`process/wasi/links.rs`).
use super::{Fixture, Scratch};
use std::fs;
use std::path::Path;

const NOENT: i32 = 44;
const LOOP: i32 = 32;
const PREVIEW1: &str = "wasi_snapshot_preview1";
/// preview1 filetypes.
const DIRECTORY: u8 = 3;
const REGULAR: u8 = 4;
const SYMLINK: u8 = 7;

/// A preopen `root` (guest `/`) beside a host file the guest must never reach.
fn scratch(name: &str) -> (Scratch, std::path::PathBuf) {
    let parent = std::env::temp_dir().join(format!("bun-wasm-links-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&parent);
    let root = parent.join("root");
    fs::create_dir_all(root.join("tmp/d")).unwrap();
    fs::write(root.join("tmp/d/a.txt"), "inside").unwrap();
    fs::write(parent.join("outside.txt"), "outside").unwrap();
    (Scratch(parent), root)
}

fn fixtures(root: &Path) -> [Fixture; 2] {
    [Fixture::at(root), Fixture::with_memory(root, true)]
}

fn put(f: &mut Fixture, at: usize, text: &str) -> (i32, i32) {
    f.write(at, text.as_bytes());
    (at as i32, text.len() as i32)
}

fn symlink(f: &mut Fixture, target: &str, fd: i32, path: &str) -> i32 {
    let (target, target_length) = put(f, 1024, target);
    let (path, length) = put(f, 1536, path);
    f.call(
        PREVIEW1,
        "path_symlink",
        (target, target_length, fd, path, length),
    )
}

fn readlink(f: &mut Fixture, fd: i32, path: &str) -> Result<String, i32> {
    let (path, length) = put(f, 1024, path);
    match f.call(
        PREVIEW1,
        "path_readlink",
        (fd, path, length, 2048, 256, 128),
    ) {
        0 => Ok(String::from_utf8(f.bytes(2048, f.word(128) as usize)).unwrap()),
        errno => Err(errno),
    }
}

/// (filetype, size) of `path`, following a final link when `follow` is set.
fn stat(f: &mut Fixture, fd: i32, follow: bool, path: &str) -> Result<(u8, u64), i32> {
    let (path, length) = put(f, 1024, path);
    match f.call(
        PREVIEW1,
        "path_filestat_get",
        (fd, follow as i32, path, length, 2048),
    ) {
        0 => Ok((
            f.bytes(2064, 1)[0],
            u64::from_le_bytes(f.bytes(2080, 8).try_into().unwrap()),
        )),
        errno => Err(errno),
    }
}

fn open(f: &mut Fixture, fd: i32, follow: bool, path: &str, oflags: i32) -> Result<i32, i32> {
    let (path, length) = put(f, 1024, path);
    // FD_READ | FD_FILESTAT_GET | FD_FILESTAT_SET_TIMES (matches O_RDONLY open rights).
    let file_rights = (1i64 << 1) | (1i64 << 21) | (1i64 << 23);
    // Directories opened with O_DIRECTORY also need PATH_OPEN | PATH_FILESTAT_GET to look up children.
    let (rights, inheriting) = if oflags & 2 != 0 {
        (file_rights | (1i64 << 13) | (1i64 << 18), file_rights)
    } else {
        (file_rights, 0i64)
    };
    let args = (
        fd,
        follow as i32,
        path,
        length,
        oflags,
        rights,
        inheriting,
        0,
        128,
    );
    match f.call(PREVIEW1, "path_open", args) {
        0 => Ok(f.word(128)),
        errno => Err(errno),
    }
}

fn path_call(f: &mut Fixture, name: &str, fd: i32, path: &str) -> i32 {
    let (path, length) = put(f, 1024, path);
    f.call(PREVIEW1, name, (fd, path, length))
}

#[test]
fn absolute_symlinks_are_stored_as_written_and_followed_from_guest_root() {
    let (_scratch, root) = scratch("absolute");
    for mut f in fixtures(&root) {
        // fd 3 is guest `/`.
        assert_eq!(symlink(&mut f, "/tmp/d/a.txt", 3, "tmp/d/abs"), 0);
        assert_eq!(
            fs::read_link(root.join("tmp/d/abs")).unwrap(),
            Path::new("/tmp/d/a.txt")
        );
        assert_eq!(
            readlink(&mut f, 3, "tmp/d/abs").as_deref(),
            Ok("/tmp/d/a.txt")
        );
        assert_eq!(stat(&mut f, 3, false, "tmp/d/abs").unwrap().0, SYMLINK);
        assert_eq!(stat(&mut f, 3, true, "tmp/d/abs"), Ok((REGULAR, 6)));
        let file = open(&mut f, 3, true, "tmp/d/abs", 0).unwrap();
        assert_eq!(f.call(PREVIEW1, "fd_filestat_get", (file, 2048)), 0);
        assert_eq!(f.bytes(2080, 1), [6]);
        assert_eq!(f.call(PREVIEW1, "fd_close", file), 0);

        // A directory link is followed as an intermediate component by every path call.
        assert_eq!(symlink(&mut f, "/tmp/d", 3, "dirlink"), 0);
        assert_eq!(stat(&mut f, 3, false, "dirlink/a.txt"), Ok((REGULAR, 6)));
        assert_eq!(stat(&mut f, 3, false, "dirlink/").unwrap().0, DIRECTORY);
        assert_eq!(
            readlink(&mut f, 3, "dirlink/abs").as_deref(),
            Ok("/tmp/d/a.txt")
        );
        assert_eq!(symlink(&mut f, "/dirlink/a.txt", 3, "dirlink/chain"), 0);
        assert_eq!(stat(&mut f, 3, true, "tmp/d/chain"), Ok((REGULAR, 6)));
        assert_eq!(
            path_call(&mut f, "path_create_directory", 3, "dirlink/made"),
            0
        );
        assert!(root.join("tmp/d/made").is_dir());
        assert_eq!(
            path_call(&mut f, "path_remove_directory", 3, "dirlink/made"),
            0
        );
        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "dirlink/chain"), 0);
        assert!(fs::symlink_metadata(root.join("tmp/d/chain")).is_err());

        // A directory opened through the link resolves `..` from where it really is.
        let directory = open(&mut f, 3, true, "dirlink", 2).unwrap();
        assert_eq!(stat(&mut f, directory, false, "a.txt"), Ok((REGULAR, 6)));
        assert_eq!(stat(&mut f, directory, true, "../d/abs"), Ok((REGULAR, 6)));
        // An absolute path ignores the directory, as with Linux `*at` calls.
        assert_eq!(
            stat(&mut f, directory, true, "/tmp/d/a.txt"),
            Ok((REGULAR, 6))
        );
        assert_eq!(f.call(PREVIEW1, "fd_close", directory), 0);

        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "dirlink"), 0);
        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "tmp/d/abs"), 0);
    }
}

#[test]
fn links_and_dot_dot_never_leave_the_preopens() {
    let (scratch, root) = scratch("confined");
    let outside = scratch.0.join("outside.txt");
    // Links a host program could follow out of the preopen, made by the host and the guest.
    std::os::unix::fs::symlink(&outside, root.join("host-absolute")).unwrap();
    std::os::unix::fs::symlink(&scratch.0, root.join("host-parent")).unwrap();
    for mut f in fixtures(&root) {
        for (target, link) in [
            ("../outside.txt", "up"),
            ("/../outside.txt", "absolute-up"),
            ("tmp/../../../outside.txt", "nested-up"),
            ("..", "updir"),
            ("/..", "absolute-updir"),
        ] {
            assert_eq!(symlink(&mut f, target, 3, link), 0);
            assert_eq!(readlink(&mut f, 3, link).as_deref(), Ok(target));
        }
        for path in [
            "up",
            "absolute-up",
            "nested-up",
            "updir/outside.txt",
            "absolute-updir/outside.txt",
            "host-absolute",
            "host-parent/outside.txt",
            "../outside.txt",
            "tmp/../../outside.txt",
        ] {
            assert_eq!(stat(&mut f, 3, true, path), Err(NOENT), "{path}");
            assert_eq!(open(&mut f, 3, true, path, 0), Err(NOENT), "{path}");
        }
        // Calls that change the filesystem through a climbing link land at guest `/`.
        assert_eq!(
            path_call(&mut f, "path_create_directory", 3, "updir/made"),
            0
        );
        assert!(root.join("made").is_dir());
        assert!(!scratch.0.join("made").exists());
        assert_eq!(symlink(&mut f, "x", 3, "absolute-updir/placed"), 0);
        assert!(fs::symlink_metadata(root.join("placed")).is_ok());
        assert!(fs::symlink_metadata(scratch.0.join("placed")).is_err());
        assert_eq!(path_call(&mut f, "path_remove_directory", 3, "made"), 0);
        for link in [
            "up",
            "absolute-up",
            "nested-up",
            "updir",
            "absolute-updir",
            "placed",
        ] {
            assert_eq!(path_call(&mut f, "path_unlink_file", 3, link), 0);
        }
        assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
    }
}

#[test]
fn absolute_link_cycles_stop_with_eloop() {
    let (_scratch, root) = scratch("loop");
    for mut f in fixtures(&root) {
        assert_eq!(symlink(&mut f, "/b", 3, "a"), 0);
        assert_eq!(symlink(&mut f, "/a", 3, "b"), 0);
        assert_eq!(stat(&mut f, 3, true, "a"), Err(LOOP));
        assert_eq!(open(&mut f, 3, true, "a/x", 0), Err(LOOP));
        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "a"), 0);
        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "b"), 0);
    }
}

fn rename(f: &mut Fixture, from: &str, to: &str) -> i32 {
    let (from, from_length) = put(f, 1024, from);
    let (to, to_length) = put(f, 1536, to);
    f.call(
        PREVIEW1,
        "path_rename",
        (3, from, from_length, 3, to, to_length),
    )
}

#[test]
fn a_directory_renamed_by_the_guest_keeps_its_descriptors_on_the_moved_directory() {
    let (_scratch, root) = scratch("rename");
    for (index, mut f) in fixtures(&root).into_iter().enumerate() {
        let (old, new) = (format!("old{index}"), format!("new{index}"));
        fs::create_dir(root.join(&old)).unwrap();
        std::os::unix::fs::symlink("/tmp/d/a.txt", root.join(&old).join("link")).unwrap();
        let directory = open(&mut f, 3, false, &old, 2).unwrap();
        assert_eq!(rename(&mut f, &old, &new), 0);
        // A new directory at the old name must not be what the held descriptor resolves from.
        fs::create_dir(root.join(&old)).unwrap();
        std::os::unix::fs::symlink("/tmp/d", root.join(&old).join("link")).unwrap();
        assert_eq!(stat(&mut f, directory, true, "link"), Ok((REGULAR, 6)));
        let file = open(&mut f, directory, true, "link", 0).unwrap();
        assert_eq!(f.call(PREVIEW1, "fd_close", file), 0);
        assert_eq!(f.call(PREVIEW1, "fd_close", directory), 0);
    }
}

#[test]
fn nofollow_and_exclusive_creation_never_follow_a_final_link() {
    let (scratch, root) = scratch("nofollow");
    let outside = scratch.0.join("outside.txt");
    std::os::unix::fs::symlink(&outside, root.join("host-absolute")).unwrap();
    for (index, mut f) in fixtures(&root).into_iter().enumerate() {
        let guest_host = format!("guest-host{index}");
        let dangling = format!("dangling{index}");
        assert_eq!(
            symlink(&mut f, outside.to_str().unwrap(), 3, &guest_host),
            0
        );
        assert_eq!(symlink(&mut f, "/tmp/d/a.txt", 3, "tmp/d/abs"), 0);
        for link in ["host-absolute", guest_host.as_str(), "tmp/d/abs"] {
            assert_eq!(open(&mut f, 3, false, link, 0), Err(LOOP), "{link}");
        }
        assert_eq!(
            symlink(&mut f, &format!("/tmp/d/{dangling}-target"), 3, &dangling),
            0
        );
        // O_CREAT|O_EXCL (oflags 1 | 4) answers EEXIST for a final link and creates nothing.
        assert_eq!(open(&mut f, 3, true, &dangling, 5), Err(20));
        assert!(!root.join(format!("tmp/d/{dangling}-target")).exists());
        // O_CREAT alone follows the dangling link and creates its target, as Linux does.
        let created = open(&mut f, 3, true, &dangling, 1).unwrap();
        assert_eq!(f.call(PREVIEW1, "fd_close", created), 0);
        assert!(root.join(format!("tmp/d/{dangling}-target")).is_file());
        assert_eq!(path_call(&mut f, "path_unlink_file", 3, "tmp/d/abs"), 0);
    }
    assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
}

#[test]
fn adopted_path_open_writes_to_the_opened_preopen_not_a_nested_mount() {
    let (scratch, root) = scratch("nested-mount");
    let nested = scratch.0.join("nested");
    fs::create_dir_all(root.join("overlay")).unwrap();
    fs::create_dir_all(&nested).unwrap();
    fs::write(root.join("overlay/value"), "ROOT").unwrap();
    fs::write(nested.join("value"), "NEST").unwrap();

    let mut f = Fixture::with_mounts(vec![
        (root.clone(), "/".into()),
        (nested.clone(), "/overlay".into()),
    ]);
    let (path, length) = put(&mut f, 1024, "overlay/value");
    let oflags_trunc = 8i32;
    let right_write = 1i64 << 6;
    assert_eq!(
        f.call(
            PREVIEW1,
            "path_open",
            (3, 1, path, length, oflags_trunc, right_write, 0i64, 0, 128),
        ),
        0
    );
    let fd = f.word(128);
    f.write(512, b"X");
    f.iovec(512, 1);
    assert_eq!(f.call(PREVIEW1, "fd_write", (fd, 32, 1, 128)), 0);
    assert_eq!(f.word(128), 1);
    assert_eq!(f.call(PREVIEW1, "fd_close", fd), 0);

    assert_eq!(fs::read_to_string(root.join("overlay/value")).unwrap(), "X");
    assert_eq!(fs::read_to_string(nested.join("value")).unwrap(), "NEST");
}

#[test]
fn adopted_regular_file_matches_path_filestat_dev_ino_and_allows_readonly_futimes() {
    let (_scratch, root) = scratch("filestat-times");
    for mut f in fixtures(&root) {
        let (path, length) = put(&mut f, 1024, "tmp/d/a.txt");
        assert_eq!(
            f.call(PREVIEW1, "path_filestat_get", (3, 1, path, length, 2048)),
            0
        );
        let path_dev = u64::from_le_bytes(f.bytes(2048, 8).try_into().unwrap());
        let path_ino = u64::from_le_bytes(f.bytes(2056, 8).try_into().unwrap());

        let ro_fd = open(&mut f, 3, true, "tmp/d/a.txt", 0).unwrap();
        assert_eq!(f.call(PREVIEW1, "fd_filestat_get", (ro_fd, 2200)), 0);
        let fd_dev = u64::from_le_bytes(f.bytes(2200, 8).try_into().unwrap());
        let fd_ino = u64::from_le_bytes(f.bytes(2208, 8).try_into().unwrap());
        assert_eq!(fd_dev, path_dev);
        assert_eq!(fd_dev, 1);
        assert_eq!(fd_ino, path_ino);

        let atim = 1_500_000_000_000_000_000i64;
        let mtim = 1_500_000_001_000_000_000i64;
        assert_eq!(
            f.call(
                PREVIEW1,
                "fd_filestat_set_times",
                (ro_fd, atim, mtim, 1 | 4)
            ),
            0
        );
        assert_eq!(f.call(PREVIEW1, "fd_filestat_get", (ro_fd, 2200)), 0);
        let updated_mtim = u64::from_le_bytes(f.bytes(2248, 8).try_into().unwrap());
        assert_eq!(updated_mtim, mtim as u64);
        assert_eq!(f.call(PREVIEW1, "fd_close", ro_fd), 0);
    }
}

/// `runtime_fs.path_realpath` from descriptor `fd`: the canonical guest path, or the errno.
fn realpath(f: &mut Fixture, fd: i32, path: &str) -> Result<String, i32> {
    let (path, length) = put(f, 1024, path);
    match f.call(
        "runtime_fs",
        "path_realpath",
        (fd, path, length, 2048, 256, 128),
    ) {
        0 => Ok(String::from_utf8(f.bytes(2048, f.word(128) as usize)).unwrap()),
        errno => Err(errno),
    }
}

#[test]
fn realpath_from_a_directory_opened_through_a_link_answers_from_its_target() {
    let (_scratch, root) = scratch("realpath-alias");
    fs::create_dir(root.join("tmp/d/sub")).unwrap();
    // Relative, so the host's own realpath resolves it the same way.
    std::os::unix::fs::symlink("tmp/d", root.join("alias")).unwrap();
    // What Linux answers for the same directories, as guest paths.
    let linux = |path: &str| {
        let real = fs::canonicalize(root.join(path)).unwrap();
        let below = real.strip_prefix(fs::canonicalize(&root).unwrap()).unwrap();
        format!("/{}", below.to_str().unwrap())
    };
    for mut f in fixtures(&root) {
        let alias = open(&mut f, 3, true, "alias", 2).unwrap();
        let sub = open(&mut f, 3, true, "alias/sub", 2).unwrap();
        let cases = [
            (alias, ".", linux("alias")),
            (alias, "a.txt", linux("alias/a.txt")),
            (alias, "sub", linux("alias/sub")),
            (sub, ".", linux("alias/sub")),
            (sub, "..", linux("alias/sub/..")),
            (sub, "../a.txt", linux("alias/sub/../a.txt")),
        ];
        for (fd, path, expected) in cases {
            assert_eq!(realpath(&mut f, fd, path), Ok(expected), "{fd} {path}");
        }
        assert_eq!(realpath(&mut f, alias, "missing"), Err(NOENT));
    }
}

#[test]
fn realpath_from_a_directory_answers_from_it_after_the_link_it_was_opened_by_is_replaced() {
    let (_scratch, root) = scratch("realpath-replaced-alias");
    for dir in ["tmp/d/sub/child", "tmp/o/sub/child"] {
        fs::create_dir_all(root.join(dir)).unwrap();
    }
    // Linux keeps the directories the descriptors hold, whatever `alias` names afterwards.
    let linux = |path: &str| {
        let real = fs::canonicalize(root.join(path)).unwrap();
        let below = real.strip_prefix(fs::canonicalize(&root).unwrap()).unwrap();
        format!("/{}", below.to_str().unwrap())
    };
    let held = [linux("tmp/d"), linux("tmp/d/sub"), linux("tmp/d/sub/child")];
    for mut f in fixtures(&root) {
        let _ = fs::remove_file(root.join("alias"));
        std::os::unix::fs::symlink("tmp/d", root.join("alias")).unwrap();
        let alias = open(&mut f, 3, true, "alias", 2).unwrap();
        let sub = open(&mut f, 3, true, "alias/sub", 2).unwrap();
        fs::remove_file(root.join("alias")).unwrap();
        std::os::unix::fs::symlink("tmp/o", root.join("alias")).unwrap();
        let cases = [
            (alias, ".", &held[0]),
            (alias, "sub/child", &held[2]),
            (sub, ".", &held[1]),
            (sub, "child", &held[2]),
            (sub, "..", &held[0]),
        ];
        for (fd, path, expected) in cases {
            assert_eq!(
                realpath(&mut f, fd, path).as_ref(),
                Ok(expected),
                "{fd} {path}"
            );
        }
        // A new open follows the replacement.
        let replaced = open(&mut f, 3, true, "alias/sub", 2).unwrap();
        assert_eq!(
            realpath(&mut f, replaced, "child"),
            Ok(linux("tmp/o/sub/child"))
        );
    }
}

#[test]
fn realpath_from_a_removed_directory_is_enoent() {
    let (_scratch, root) = scratch("realpath-removed");
    for (index, mut f) in fixtures(&root).into_iter().enumerate() {
        // Linux gives a removed directory no path, and a new one in its place is another
        // directory, which the descriptor does not hold.
        let removed = format!("removed-{index}");
        let replaced = format!("replaced-{index}");
        fs::create_dir(root.join(&removed)).unwrap();
        fs::create_dir(root.join(&replaced)).unwrap();
        let gone = open(&mut f, 3, true, &removed, 2).unwrap();
        let swapped = open(&mut f, 3, true, &replaced, 2).unwrap();
        assert_eq!(realpath(&mut f, gone, "."), Ok(format!("/{removed}")));
        assert_eq!(path_call(&mut f, "path_remove_directory", 3, &removed), 0);
        assert_eq!(path_call(&mut f, "path_remove_directory", 3, &replaced), 0);
        fs::create_dir(root.join(&replaced)).unwrap();
        for (fd, path) in [(gone, "."), (gone, "x"), (swapped, "."), (swapped, "..")] {
            assert_eq!(realpath(&mut f, fd, path), Err(NOENT), "{fd} {path}");
        }
        // The directory now at that name answers for a new descriptor.
        let fresh = open(&mut f, 3, true, &replaced, 2).unwrap();
        assert_eq!(realpath(&mut f, fresh, "."), Ok(format!("/{replaced}")));
    }
}
