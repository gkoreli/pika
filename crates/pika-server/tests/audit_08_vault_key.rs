//! `<data-dir>/vault.key` contracts: created once, never replaced, and never used unsaved.

mod common;

use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Output};
use std::sync::Barrier;

use pika::config::ensure_local_vault_key;
use tempfile::TempDir;

/// Runs `pika serve` without a login configured, so a start that gets past the vault key always
/// ends with exit status 2 instead of listening.
fn serve(data_dir: &Path, vault_key: Option<&OsStr>) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_pika"));
    cmd.arg("--data-dir")
        .arg(data_dir)
        .args(["serve", "--bind", "127.0.0.1:0", "--prices", "off"]);
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("PIKA_") {
            cmd.env_remove(name);
        }
    }
    if let Some(key) = vault_key {
        cmd.env("PIKA_VAULT_KEY", key);
    }
    cmd.output().unwrap()
}

#[track_caller]
fn assert_passes_vault_key(out: &Output) {
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(2), "stderr: {stderr}");
}

#[track_caller]
fn assert_refuses(out: &Output, key_path: &Path) {
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(out.status.code(), Some(1), "stderr: {stderr}");
    assert!(stderr.contains(key_path.to_str().unwrap()), "stderr: {stderr}");
}

fn entries(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

#[test]
fn audit_08_missing_key_is_created_private_and_stays_stable() {
    let dir = TempDir::new().unwrap();
    let data = dir.path().join("data");
    let key_path = data.join("vault.key");

    assert_passes_vault_key(&serve(&data, None));
    let created = std::fs::read_to_string(&key_path).unwrap();
    let key = created.trim();
    assert_eq!(key.len(), 64);
    assert!(key.bytes().all(|b| b.is_ascii_hexdigit()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&key_path).unwrap().permissions().mode();
        assert_eq!(mode & 0o7777, 0o600);
    }

    assert_passes_vault_key(&serve(&data, None));
    assert_eq!(std::fs::read_to_string(&key_path).unwrap(), created);
    let vault_files: Vec<_> = entries(&data).into_iter().filter(|n| n.contains("vault")).collect();
    assert_eq!(vault_files, ["vault.key"], "no temporary key file may remain");
}

#[test]
fn audit_08_concurrent_first_starts_share_one_key() {
    const STARTS: usize = 16;
    let dir = TempDir::new().unwrap();
    let data = dir.path().join("data");
    let barrier = Barrier::new(STARTS);
    let keys: Vec<String> = std::thread::scope(|s| {
        let starts: Vec<_> = (0..STARTS)
            .map(|_| {
                s.spawn(|| {
                    barrier.wait();
                    ensure_local_vault_key(&data).unwrap()
                })
            })
            .collect();
        starts.into_iter().map(|t| t.join().unwrap()).collect()
    });
    let saved = std::fs::read_to_string(data.join("vault.key")).unwrap();
    assert!(keys.iter().all(|key| key == saved.trim()));
    assert_eq!(entries(&data), ["vault.key"]);
}

#[test]
fn audit_08_empty_key_refuses_to_start_and_stays_empty() {
    for content in ["", " \n"] {
        let dir = TempDir::new().unwrap();
        let key_path = dir.path().join("vault.key");
        std::fs::write(&key_path, content).unwrap();

        assert_refuses(&serve(dir.path(), None), &key_path);
        assert_eq!(std::fs::read_to_string(&key_path).unwrap(), content);
        assert_eq!(entries(dir.path()), ["vault.key"]);
    }
}

#[test]
fn audit_08_unreadable_key_refuses_to_start_and_is_left_alone() {
    let dir = TempDir::new().unwrap();
    let key_path = dir.path().join("vault.key");
    std::fs::create_dir(&key_path).unwrap();
    assert_refuses(&serve(dir.path(), None), &key_path);
    assert!(key_path.is_dir());
    assert_eq!(entries(dir.path()), ["vault.key"]);

    let dir = TempDir::new().unwrap();
    let key_path = dir.path().join("vault.key");
    let not_utf8 = [0xff_u8, 0xfe, b'\n'];
    std::fs::write(&key_path, not_utf8).unwrap();
    assert_refuses(&serve(dir.path(), None), &key_path);
    assert_eq!(std::fs::read(&key_path).unwrap(), not_utf8);
    assert_eq!(entries(dir.path()), ["vault.key"]);
}

#[test]
fn audit_08_unsaved_key_refuses_to_start() {
    // A regular file where the data directory's parent should be.
    let dir = TempDir::new().unwrap();
    let blocker = dir.path().join("blocker");
    std::fs::write(&blocker, "").unwrap();
    let data = blocker.join("data");
    assert_refuses(&serve(&data, None), &data.join("vault.key"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        // The key's name is taken by a link that leads nowhere, so nothing can be saved there.
        let dir = TempDir::new().unwrap();
        let key_path = dir.path().join("vault.key");
        std::os::unix::fs::symlink(dir.path().join("absent/key"), &key_path).unwrap();
        assert_refuses(&serve(dir.path(), None), &key_path);
        assert!(key_path.is_symlink());
        assert_eq!(entries(dir.path()), ["vault.key"]);

        // Directory modes do not bind root, so this case applies only when they are enforced.
        let dir = TempDir::new().unwrap();
        let set_mode = |mode| {
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode)).unwrap();
        };
        set_mode(0o500);
        let enforced = std::fs::create_dir(dir.path().join("probe")).is_err();
        let out = enforced.then(|| serve(dir.path(), None));
        set_mode(0o700);
        if let Some(out) = out {
            assert_refuses(&out, &dir.path().join("vault.key"));
            assert!(entries(dir.path()).is_empty());
        }
    }
}

#[test]
fn audit_08_configured_key_does_not_touch_the_file() {
    let configured = "ab".repeat(32);
    let configured = OsStr::new(&configured);

    let dir = TempDir::new().unwrap();
    assert_passes_vault_key(&serve(dir.path(), Some(configured)));
    assert!(!dir.path().join("vault.key").exists());

    let dir = TempDir::new().unwrap();
    let key_path = dir.path().join("vault.key");
    std::fs::write(&key_path, "").unwrap();
    assert_passes_vault_key(&serve(dir.path(), Some(configured)));
    assert_eq!(std::fs::read(&key_path).unwrap(), b"");

    // A configured key that cannot be read is an error, not a reason to use the file.
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let dir = TempDir::new().unwrap();
        let out = serve(dir.path(), Some(OsStr::from_bytes(&[0xff, 0xfe])));
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(1), "stderr: {stderr}");
        assert!(stderr.contains("PIKA_VAULT_KEY"), "stderr: {stderr}");
        assert!(entries(dir.path()).is_empty());
    }
}
