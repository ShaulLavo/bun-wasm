//! `fd_readdir` conformance cases shared by bun-wasm's two directory implementations: the
//! vendored wasmtime-wasi preview1 adapter and promoted process descriptors. Each implementation
//! supplies its own way to open a directory and call `fd_readdir`; the cases and their expected
//! listings are the same. Cookies follow Waffle's browser `fd_readdir`: `.` is 1, `..` is 2, and
//! past those a cookie names the entry it follows.

use std::path::{Path, PathBuf};

/// One open directory description.
pub(crate) trait ReaddirSubject {
    /// One `fd_readdir` call with a buffer of `len` bytes: the bytes written, or the WASI errno.
    fn readdir(&mut self, cookie: u64, len: usize) -> Result<Vec<u8>, i32>;
}

const EINVAL: i32 = 28;
/// A dirent is d_next (u64), d_ino (u64), d_namlen (u32), d_type (u8) and padding.
const DIRENT_HEADER: usize = 24;
/// Where a dirent header's padding starts, after d_type.
const DIRENT_PADDING: usize = 21;

/// One case: the scratch directory it owns, and how to open a description on it.
type Case<S> = fn(&Path, &dyn Fn(&Path) -> S);

/// Runs every case. `open` opens a new description on a directory; `label` keeps the scratch
/// directories of different implementations apart.
pub(crate) fn run<S: ReaddirSubject>(label: &str, open: impl Fn(&Path) -> S) {
    let cases: [(&str, Case<S>); 9] = [
        ("fresh", fresh_listing_is_the_same_in_any_page_size),
        (
            "unlinked-pages",
            pages_one_listing_while_entries_are_unlinked,
        ),
        (
            "unlinked-cookie",
            resumes_after_a_cookie_whose_entry_was_unlinked,
        ),
        ("unknown-cookie", refuses_a_cookie_it_never_issued),
        ("empty-buffer", an_empty_buffer_issues_no_cookie),
        (
            "rewind",
            a_rewind_of_only_the_dots_still_starts_a_new_listing,
        ),
        ("replaced", an_entry_replaced_between_pages_has_its_new_type),
        (
            "unreadable",
            an_unreadable_directory_answers_alike_at_every_buffer_size,
        ),
        (
            "unreadable-continuation",
            a_continuation_after_the_directory_became_unreadable_answers_alike,
        ),
    ];
    for (case, check) in cases {
        let scratch = Scratch::new(&format!("{label}-{case}"));
        check(&scratch.0, &open);
    }
}

struct Page {
    names: Vec<String>,
    /// The WASI `d_type` of each name.
    types: Vec<u8>,
    next: u64,
    end: bool,
}

/// The names of the complete entries in one page, the cookie that continues after them, and
/// whether the page ended the listing.
fn page(subject: &mut impl ReaddirSubject, cookie: u64, len: usize) -> Page {
    let bytes = subject
        .readdir(cookie, len)
        .unwrap_or_else(|errno| panic!("fd_readdir at cookie {cookie} failed with {errno}"));
    let (mut names, mut types, mut next, mut at) = (Vec::new(), Vec::new(), cookie, 0);
    while at + DIRENT_HEADER <= bytes.len() {
        let d_next = u64::from_le_bytes(bytes[at..at + 8].try_into().unwrap());
        let namlen = u32::from_le_bytes(bytes[at + 16..at + 20].try_into().unwrap()) as usize;
        let end = at + DIRENT_HEADER + namlen;
        if end > bytes.len() {
            break;
        }
        names.push(String::from_utf8(bytes[at + DIRENT_HEADER..end].to_vec()).unwrap());
        types.push(bytes[at + 20]);
        (next, at) = (d_next, end);
    }
    Page {
        names,
        types,
        next,
        end: bytes.len() < len,
    }
}

/// Reads pages of `len` bytes from `cookie` to the end of the listing. A listing of `limit`
/// entries takes fewer pages than that, so a cookie that stops advancing fails the case instead
/// of looping.
fn rest(subject: &mut impl ReaddirSubject, cookie: u64, len: usize, limit: usize) -> Vec<String> {
    let (mut seen, mut cookie) = (Vec::new(), cookie);
    for _ in 0..limit {
        let page = page(subject, cookie, len);
        seen.extend(page.names);
        if page.end {
            return seen;
        }
        assert_ne!(page.next, cookie, "a full page left the cookie at {cookie}");
        cookie = page.next;
    }
    panic!("no end of the listing after {limit} pages: {seen:?}");
}

fn create(root: &Path, names: &[String]) {
    for name in names {
        std::fs::write(root.join(name), b"").unwrap();
    }
}

/// Names of different lengths, created out of name order, read whole through pages of every
/// size from one entry to many: each page size gives `.`, `..` and then every name in byte
/// order, once.
fn fresh_listing_is_the_same_in_any_page_size<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    let names: Vec<String> = (0..300)
        .map(|index| format!("n{:03}{}", index * 7 % 300, "x".repeat(index % 17)))
        .collect();
    create(root, &names);
    let mut expected = names.clone();
    expected.sort();
    expected.splice(0..0, [".".to_string(), "..".to_string()]);
    for len in [64, 100, 160, 1000, 4096] {
        let mut subject = open(root);
        assert_eq!(
            rest(&mut subject, 0, len, 400),
            expected,
            "pages of {len} bytes"
        );
    }
}

/// Entries unlinked between pages, whether already returned or not, neither shift nor repeat
/// the rest, and one unlinked before it was returned is not returned later.
fn pages_one_listing_while_entries_are_unlinked<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    let names: Vec<String> = (0..100).map(|index| format!("entry-{index:03}")).collect();
    create(root, &names);
    let mut subject = open(root);
    // Room for five 33-byte entries, so the listing takes several pages.
    let first = page(&mut subject, 0, 160);
    assert!(!first.end);
    let mut seen = first.names;
    let returned = names.iter().find(|name| seen.contains(name)).unwrap();
    let pending = names.iter().find(|name| !seen.contains(name)).unwrap();
    std::fs::remove_file(root.join(returned)).unwrap();
    std::fs::remove_file(root.join(pending)).unwrap();
    seen.extend(rest(&mut subject, first.next, 160, names.len()));
    assert!(
        !seen.contains(pending),
        "{pending} returned after its unlink: {seen:?}"
    );
    for name in names.iter().filter(|name| *name != pending) {
        let count = seen.iter().filter(|seen| *seen == name).count();
        assert_eq!(
            count, 1,
            "{name} after unlinking {returned} and {pending}: {seen:?}"
        );
    }
}

/// Resuming after an entry that is gone, or after an earlier one went, continues at the next
/// surviving name. Positional cookies lost `b-long-name` here.
fn resumes_after_a_cookie_whose_entry_was_unlinked<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    let names = ["a", "b-long-name", "c", "d"].map(String::from);
    for unlinked in [&["a"][..], &["a", "c"][..]] {
        create(root, &names);
        let mut subject = open(root);
        // `.` (25 bytes), `..` (26), `a` (25), then only the header of `b-long-name`.
        let first = page(&mut subject, 0, 25 + 26 + 25 + DIRENT_HEADER + 2);
        assert!(!first.end);
        assert_eq!(first.names, [".", "..", "a"]);
        for name in unlinked {
            std::fs::remove_file(root.join(name)).unwrap();
        }
        let expected: Vec<&str> = ["b-long-name", "c", "d"]
            .into_iter()
            .filter(|name| !unlinked.contains(name))
            .collect();
        assert_eq!(rest(&mut subject, first.next, 4096, names.len()), expected);
    }
}

/// A cookie this description never issued is refused rather than read as a position.
fn refuses_a_cookie_it_never_issued<S: ReaddirSubject>(root: &Path, open: &dyn Fn(&Path) -> S) {
    create(root, &["a".to_string()]);
    let mut subject = open(root);
    assert_eq!(subject.readdir(99, 4096), Err(EINVAL));
    assert_eq!(
        subject.readdir(99, 0),
        Err(EINVAL),
        "an empty buffer still checks the cookie"
    );
}

/// A call that writes nothing issues no cookie: after an empty read at cookie 2, cookie 3 was
/// never returned, so it stays unknown.
fn an_empty_buffer_issues_no_cookie<S: ReaddirSubject>(root: &Path, open: &dyn Fn(&Path) -> S) {
    create(root, &["a".to_string()]);
    let mut subject = open(root);
    assert_eq!(subject.readdir(2, 0), Ok(Vec::new()));
    assert_eq!(subject.readdir(3, 4096), Err(EINVAL));
    assert_eq!(page(&mut subject, 2, 4096).names, ["a"]);
}

/// A read at cookie 0 starts a new traversal even when `.` and `..` fill its page, so an entry
/// created during an unfinished traversal is listed when the guest rewinds and resumes at
/// cookie 2.
fn a_rewind_of_only_the_dots_still_starts_a_new_listing<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    create(root, &["a".to_string(), "c".to_string()]);
    let mut subject = open(root);
    // A traversal left unfinished: `.` (25 bytes), `..` (26), `a` (25), then only the header of `c`.
    let first = page(&mut subject, 0, 25 + 26 + 25 + DIRENT_HEADER);
    assert_eq!(first.names, [".", "..", "a"]);
    assert!(!first.end);
    create(root, &["b".to_string()]);
    let dots = page(&mut subject, 0, 25 + 26);
    assert_eq!((dots.names, dots.next), (vec![".".into(), "..".into()], 2));
    assert_eq!(rest(&mut subject, 2, 4096, 4), ["a", "b", "c"]);
}

/// An entry not yet returned that is replaced by a directory is returned as a directory, so a
/// recursive walk descends into it.
fn an_entry_replaced_between_pages_has_its_new_type<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    const REGULAR_FILE: u8 = 4;
    const DIRECTORY: u8 = 3;
    create(root, &["a".to_string(), "b".to_string()]);
    let mut subject = open(root);
    // `.` (25 bytes), `..` (26), `a` (25), then only the header of `b`.
    let first = page(&mut subject, 0, 25 + 26 + 25 + DIRENT_HEADER);
    assert_eq!(
        (first.names, first.types[2]),
        (vec![".".into(), "..".into(), "a".into()], REGULAR_FILE)
    );
    std::fs::remove_file(root.join("b")).unwrap();
    std::fs::create_dir(root.join("b")).unwrap();
    let rest = page(&mut subject, first.next, 4096);
    assert_eq!(
        (rest.names, rest.types),
        (vec!["b".to_string()], vec![DIRECTORY])
    );
}

/// A directory whose permissions are removed after it was opened answers a read at cookie 0 the
/// same way at every buffer size: the same error, or the start of the same page. A buffer that
/// only `.` (25 bytes) and `..` (26) fill must not succeed where a longer one fails.
fn an_unreadable_directory_answers_alike_at_every_buffer_size<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    create(root, &["a".to_string()]);
    let mut subject = open(root);
    let _locked = Locked::new(root);
    answers_alike(&mut subject, 0, &[0, 1, 25, 25 + 26, 25 + 26 + 1]);
}

/// The same holds for a traversal already under way when the permissions go: after a page that
/// held only `.`, a read at cookie 1 that only `..` (26 bytes) fills must not succeed where a
/// longer one, which reaches `a`, fails.
fn a_continuation_after_the_directory_became_unreadable_answers_alike<S: ReaddirSubject>(
    root: &Path,
    open: &dyn Fn(&Path) -> S,
) {
    create(root, &["a".to_string()]);
    let mut subject = open(root);
    assert_eq!(page(&mut subject, 0, 25).names, ["."]);
    let _locked = Locked::new(root);
    answers_alike(&mut subject, 1, &[0, 1, 26, 26 + 1]);
}

/// Reads at `cookie` with each of `lens` bytes answer like one 4096-byte read: the same error,
/// or the start of the same bytes, apart from each header's padding. The short reads come first,
/// because a failed read may drop what a traversal cached and so make later reads agree.
fn answers_alike(subject: &mut impl ReaddirSubject, cookie: u64, lens: &[usize]) {
    let answers: Vec<_> = lens
        .iter()
        .map(|&len| subject.readdir(cookie, len).map(|bytes| defined(&bytes)))
        .collect();
    let full = subject.readdir(cookie, 4096).map(|bytes| defined(&bytes));
    for (&len, answer) in lens.iter().zip(answers) {
        let expected = full
            .clone()
            .map(|bytes| bytes[..len.min(bytes.len())].to_vec());
        assert_eq!(answer, expected, "a {len}-byte buffer at cookie {cookie}");
    }
}

/// `bytes` with the padding after each whole header's `d_type` zeroed: WASI defines no value
/// for it, so two correct answers may differ there.
fn defined(bytes: &[u8]) -> Vec<u8> {
    let mut bytes = bytes.to_vec();
    let mut at = 0;
    while at + DIRENT_HEADER <= bytes.len() {
        bytes[at + DIRENT_PADDING..at + DIRENT_HEADER].fill(0);
        let namlen = u32::from_le_bytes(bytes[at + 16..at + 20].try_into().unwrap()) as usize;
        at += DIRENT_HEADER + namlen;
    }
    bytes
}

/// Removes every permission from a directory, and restores them when dropped.
struct Locked<'a>(&'a Path);

impl<'a> Locked<'a> {
    fn new(dir: &'a Path) -> Self {
        set_mode(dir, 0o000);
        Self(dir)
    }
}

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        set_mode(self.0, 0o755);
    }
}

fn set_mode(dir: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// A scratch directory, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(label: &str) -> Self {
        let root =
            std::env::temp_dir().join(format!("bun-wasm-readdir-{label}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        Self(root)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
