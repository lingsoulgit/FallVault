//! Write a durable journal before replacing anything. Its removal is the commit point.
//! Database copies stay under the user's app config folder, never in a release directory.
use super::*;
use std::os::windows::fs::OpenOptionsExt;

const RECORD: &str = ".fv-rollback.json";
const PLUGIN: &str = ".fv-plugin-update.json";
const DB: &str = "fallvault.db";
const FAILED: &str = "rollback_failed";

pub(super) fn config() -> Result<PathBuf> {
    let app: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).map_err(|_| INVALID)?;
    Ok(dirs::config_dir()
        .ok_or(WRITE)?
        .join(app["identifier"].as_str().ok_or(INVALID)?))
}

fn exclusive(base: &Path, file: &str) -> Result<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(base.join(file))
        .map_err(|e| {
            if matches!(e.raw_os_error(), Some(32 | 33)) {
                "update_busy"
            } else {
                WRITE
            }
        })
}

pub(super) fn lock(base: &Path) -> Result<fs::File> {
    exclusive(base, ".fv-update.lock")
}

fn gate(base: &Path) -> Result<fs::File> {
    fs::create_dir_all(base).map_err(|_| WRITE)?;
    exclusive(base, ".fv-update.gate")
}

pub(super) fn reserve(base: &Path) -> Result<fs::File> {
    let guard = gate(base)?;
    let _worker = lock(base)?;
    if pending(base)? {
        return Err("update_busy");
    }
    Ok(guard)
}

pub(super) fn browser_pending(root: &Path) -> bool {
    root.join(PLUGIN).try_exists().unwrap_or(true)
}

fn record<T: Serialize>(path: &Path, item: &T) -> Result<()> {
    let tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or(WRITE)?).map_err(|_| WRITE)?;
    serde_json::to_writer(tmp.as_file(), item).map_err(|_| WRITE)?;
    tmp.as_file().sync_all().map_err(|_| WRITE)?;
    tmp.persist_noclobber(path).map_err(|_| WRITE)?;
    Ok(())
}

fn load<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    if linked(path)? {
        return Err(FAILED);
    }
    serde_json::from_slice(&fs::read(path).map_err(|_| FAILED)?).map_err(|_| FAILED)
}

fn name(dir: &Path) -> Result<String> {
    dir.file_name()
        .and_then(|n| n.to_str())
        .filter(|n| stage_name(n))
        .map(String::from)
        .ok_or(INVALID)
}

fn safe_dir(base: &Path, id: &str) -> Result<PathBuf> {
    if !stage_name(id) {
        return Err(FAILED);
    }
    let path = base.join(id);
    if linked(&path)? || !path.is_dir() {
        return Err(FAILED);
    }
    Ok(path)
}

fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(WRITE),
    }
}

// Copy to a sibling and atomically replace the destination. Never leave a gap
// where double-clicking fallvault.exe cannot initiate recovery.
pub(super) fn atomic_copy(from: &Path, to: &Path) -> Result<()> {
    if linked(from)? || (to.try_exists().map_err(|_| WRITE)? && linked(to)?) {
        return Err(WRITE);
    }
    let mut tmp = tempfile::NamedTempFile::new_in(to.parent().ok_or(WRITE)?).map_err(|_| WRITE)?;
    std::io::copy(
        &mut fs::File::open(from).map_err(|_| WRITE)?,
        tmp.as_file_mut(),
    )
    .map_err(|_| WRITE)?;
    tmp.as_file().sync_all().map_err(|_| WRITE)?;
    tmp.persist(to).map_err(|_| WRITE)?;
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Journal {
    install: PathBuf,
    id: String,
    runner: String,
    executable: String,
    background: Option<String>,
    database: String,
}

// Called on the helper thread after the previous process exited. VACUUM INTO
// includes committed WAL frames and leaves a standalone, consistent SQLite file.
fn database_copy(from: &Path, to: &Path) -> Result<()> {
    use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
    if linked(from)? || !from.is_file() {
        return Err(WRITE);
    }
    let path = to.to_str().ok_or(WRITE)?;
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| WRITE)?;
    rt.block_on(async {
        let opts = SqliteConnectOptions::new().filename(from).read_only(true);
        let mut conn = SqliteConnection::connect_with(&opts)
            .await
            .map_err(|_| WRITE)?;
        sqlx::query("VACUUM INTO ?")
            .bind(path)
            .execute(&mut conn)
            .await
            .map_err(|_| WRITE)?;
        conn.close().await.map_err(|_| WRITE)?;
        let mut copy = SqliteConnection::connect_with(&opts.filename(to))
            .await
            .map_err(|_| WRITE)?;
        let check: String = sqlx::query_scalar("PRAGMA quick_check")
            .fetch_one(&mut copy)
            .await
            .map_err(|_| WRITE)?;
        copy.close().await.map_err(|_| WRITE)?;
        if check != "ok" {
            return Err(WRITE);
        }
        fs::OpenOptions::new()
            .write(true)
            .open(to)
            .and_then(|f| f.sync_all())
            .map_err(|_| WRITE)
    })
}

pub(super) fn begin(root: &Path, base: &Path, runner: &Path) -> Result<()> {
    let tx = staging(base)?;
    let save = tx.path();
    let backup = |source: &str, dest: &str| {
        atomic_copy(&root.join(source), &save.join(dest))?;
        archive::hash(&save.join(dest))
    };
    database_copy(&base.join(DB), &save.join(DB))?;
    let item = Journal {
        install: root.to_owned(),
        id: name(save)?,
        runner: name(runner)?,
        executable: backup(EXE, "old.exe")?,
        background: if root.join(BG).try_exists().map_err(|_| WRITE)? {
            Some(backup(BG, "old.png")?)
        } else {
            None
        },
        database: archive::hash(&save.join(DB))?,
    };
    record(&base.join(RECORD), &item)?;
    let _ = tx.keep();
    Ok(())
}

pub(super) fn pending(base: &Path) -> Result<bool> {
    base.join(RECORD).try_exists().map_err(|_| WRITE)
}

pub(super) fn finish(root: &Path, base: &Path, restore: bool) -> Result<()> {
    let item: Journal = load(&base.join(RECORD))?;
    if root != item.install {
        return Err(FAILED);
    }
    let save = safe_dir(base, &item.id)?;
    if restore {
        let check = |p: &str, h: &str| -> Result<()> {
            if linked(&save.join(p))? || archive::hash(&save.join(p))? != h {
                return Err(FAILED);
            }
            Ok(())
        };
        check("old.exe", &item.executable)?;
        check(DB, &item.database)?;
        if let Some(bg) = &item.background {
            check("old.png", bg)?;
        }
        if linked(&root.join("resources"))? {
            return Err(FAILED);
        }
        atomic_copy(&save.join("old.exe"), &root.join(EXE))?;
        if item.background.is_some() {
            atomic_copy(&save.join("old.png"), &root.join(BG))?;
        } else {
            remove(&root.join(BG))?;
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            remove(&base.join(format!("{DB}{suffix}")))?;
        }
        atomic_copy(&save.join(DB), &base.join(DB))?;
    }
    remove(&base.join(RECORD))?;
    let _ = clean_one(&save, true);
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct BrowserSwap {
    id: String,
    target: String,
}

pub(super) fn swap_browser(root: &Path, stage: &Path, target: &Path, version: &str) -> Result<()> {
    let next = stage.join("next");
    let old = stage.join("previous");
    let journal = root.join(PLUGIN);
    let item = BrowserSwap {
        id: name(stage)?,
        target: target
            .file_name()
            .ok_or(WRITE)?
            .to_string_lossy()
            .into_owned(),
    };
    record(&journal, &item)?;
    let result = replace(target, &next, &old, || {
        if browser_version(target)? != version {
            return Err(INVALID);
        }
        archive::browser_files(target)?;
        remove(&journal)
    });
    if result.is_err() && result != Err(FAILED) && remove(&journal).is_err() {
        return Err(FAILED);
    }
    result
}

fn recover_browser(root: &Path) -> Result<()> {
    let path = root.join(PLUGIN);
    let item: BrowserSwap = load(&path)?;
    if !matches!(item.target.as_str(), BROWSER | LEGACY) {
        return Err(FAILED);
    }
    let dir = safe_dir(root, &item.id)?;
    let target = root.join(&item.target);
    let previous = dir.join("previous");
    if previous.try_exists().map_err(|_| WRITE)? {
        if linked(&previous)? {
            return Err(FAILED);
        }
        check_browser_files(&previous, "")?;
        browser_version(&previous)?;
        if target.try_exists().map_err(|_| WRITE)? {
            if linked(&target)? {
                return Err(FAILED);
            }
            check_browser_files(&target, "")?;
            fs::rename(&target, dir.join("next")).map_err(|_| FAILED)?;
        }
        fs::rename(&previous, &target).map_err(|_| FAILED)?;
    }
    remove(&path)?;
    let _ = clean_one(&dir, false);
    Ok(())
}

const OWNER: &str = ".fv-owner";

pub(super) fn owned_stage(root: &Path) -> Result<tempfile::TempDir> {
    let tx = tempfile::Builder::new()
        .prefix(".fv-update-")
        .tempdir_in(root)
        .map_err(|_| WRITE)?;
    let tag = format!("FallVault/1:{}", name(tx.path())?);
    fs::write(tx.path().join(OWNER), tag).map_err(|_| WRITE)?;
    Ok(tx)
}

// Validate the whole tree before deleting even a single file. Do not follow
// reparse points or remove anything just because its name starts with .fv-.
fn collect(
    dir: &Path,
    sub: &str,
    db: bool,
    files: &mut Vec<PathBuf>,
    dirs: &mut Vec<PathBuf>,
) -> Result<()> {
    for entry in fs::read_dir(dir).map_err(|_| WRITE)? {
        let path = entry.map_err(|_| WRITE)?.path();
        if linked(&path)? {
            return Err(INVALID);
        }
        let leaf = path.file_name().and_then(|s| s.to_str()).ok_or(INVALID)?;
        if sub.is_empty() && leaf == OWNER {
            continue;
        }
        let rel = format!("{sub}{leaf}");
        if path.is_dir() {
            if db
                || !matches!(
                    rel.as_str(),
                    "next"
                        | "inspect"
                        | "previous"
                        | "next/assets"
                        | "inspect/assets"
                        | "previous/assets"
                        | "inspect/resources"
                        | "next/resources"
                )
            {
                return Err(INVALID);
            }
            collect(&path, &format!("{rel}/"), db, files, dirs)?;
            dirs.push(path);
            continue;
        }
        let known = if db {
            matches!(
                leaf,
                DB | "old.exe"
                    | "old.png"
                    | "fallvault.db-journal"
                    | "fallvault.db-wal"
                    | "fallvault.db-shm"
            )
        } else if let Some((folder, n)) = rel.split_once('/') {
            allowed(Component::Browser, n)
                || (folder != "previous" && allowed(Component::Desktop, n))
        } else {
            matches!(
                leaf,
                RUNNER | "held" | "ready" | "failed" | "update.sig" | "update.zip"
            )
        };
        if !known || !path.is_file() {
            return Err(INVALID);
        }
        files.push(path);
    }
    Ok(())
}

fn clean_one(dir: &Path, db: bool) -> Result<()> {
    let id = name(dir)?;
    let marker = dir.join(OWNER);
    if linked(dir)?
        || !dir.is_dir()
        || linked(&marker)?
        || fs::metadata(&marker).map_err(|_| WRITE)?.len() > 128
        || fs::read_to_string(&marker).map_err(|_| WRITE)? != format!("FallVault/1:{id}")
    {
        return Err(INVALID);
    }
    let mut files = vec![];
    let mut dirs = vec![];
    collect(dir, "", db, &mut files, &mut dirs)?;
    for path in files {
        remove(&path)?;
    }
    for folder in dirs {
        fs::remove_dir(folder).map_err(|_| WRITE)?;
    }
    remove(&marker)?;
    fs::remove_dir(dir).map_err(|_| WRITE)
}

// Only called with both locks held and no active desktop transaction.
fn cleanup(base: &Path, db: bool) {
    if pending(base) != Ok(false) || browser_pending(base) {
        return;
    }
    let Ok(list) = fs::read_dir(base) else { return };
    for entry in list.flatten() {
        if entry.file_name().to_str().is_some_and(stage_name) {
            let _ = clean_one(&entry.path(), db);
        }
    }
}

// Called before any WebView or database is opened. A live updater owns the
// lock; only its own child is permitted to attempt startup during migration.
pub(super) fn startup(root: &Path, base: &Path) -> Result<bool> {
    if pending(base)? {
        let item: Journal = load(&base.join(RECORD))?;
        if item.install != root {
            return Err(FAILED);
        }
        if std::env::var(STAGE_ENV).ok().as_ref() == Some(&item.runner) {
            return Ok(false);
        }
    }
    let _gate = gate(base)?;
    let worker = lock(base)?;
    if pending(base)? {
        drop(worker);
        launch_runner(root, None)?;
        return Ok(true);
    }
    // Extension recovery never gates opening the desktop vault.
    if browser_pending(root) {
        let _ = recover_browser(root);
    }
    if !browser_pending(root) {
        cleanup(root, false);
    }
    cleanup(base, true);
    Ok(false)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    fn sql(base: &Path, commands: &str) -> String {
        use sqlx::{sqlite::SqliteConnectOptions, Connection, SqliteConnection};
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let opts = SqliteConnectOptions::new()
                    .filename(base.join(DB))
                    .create_if_missing(true);
                let mut db = SqliteConnection::connect_with(&opts).await.unwrap();
                if !commands.is_empty() {
                    sqlx::raw_sql(commands).execute(&mut db).await.unwrap();
                }
                let result = sqlx::query_scalar::<_, String>("SELECT name FROM entries")
                    .fetch_one(&mut db)
                    .await
                    .unwrap();
                db.close().await.unwrap();
                result
            })
    }
    pub(crate) fn seed(base: &Path) {
        sql(base,"CREATE TABLE entries (name TEXT /* 测试名称 */); INSERT INTO entries VALUES('original')");
    }
    pub(crate) fn migrate(base: &Path) {
        sql(
            base,
            "ALTER TABLE entries ADD COLUMN added TEXT; UPDATE entries SET name='changed'",
        );
    }
    pub(crate) fn assert_original(base: &Path) {
        assert_eq!(
            sql(base, "ALTER TABLE entries ADD COLUMN added TEXT"),
            "original"
        );
        assert!(!pending(base).unwrap());
    }
    #[test]
    fn interrupted_migration_and_partial_rollback_are_recoverable() {
        let install = tempfile::tempdir().unwrap();
        let root = install.path();
        let config = tempfile::tempdir().unwrap();
        let base = config.path();
        let stage = staging(root).unwrap();
        fs::create_dir(root.join("resources")).unwrap();
        fs::write(root.join(EXE), b"first").unwrap();
        seed(base);
        begin(root, base, stage.path()).unwrap();
        fs::write(root.join(EXE), b"second").unwrap();
        fs::write(root.join(BG), b"new").unwrap();
        migrate(base);
        assert!(pending(base).unwrap());
        assert!(finish(base, base, true).is_err());
        let busy = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(base.join(DB))
            .unwrap();
        assert!(finish(root, base, true).is_err());
        assert!(pending(base).unwrap());
        drop(busy);
        fs::write(base.join("fallvault.db-wal"), b"stale").unwrap();
        finish(root, base, true).unwrap();
        assert_eq!(fs::read(root.join(EXE)).unwrap(), b"first");
        assert!(!root.join(BG).exists());
        assert!(!base.join("fallvault.db-wal").exists());
        assert_original(base);
    }
    #[test]
    fn no_journal_for_unreadable_db_or_invalid_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let stage = staging(root.path()).unwrap();
        fs::write(root.path().join(DB), b"bad data").unwrap();
        assert!(begin(root.path(), root.path(), stage.path()).is_err());
        assert!(!pending(root.path()).unwrap());
        assert_eq!(fs::read(root.path().join(DB)).unwrap(), b"bad data");
    }
    #[test]
    fn invalid_browser_recovery_never_blocks_desktop() {
        let install = tempfile::tempdir().unwrap();
        let config = tempfile::tempdir().unwrap();
        let root = install.path();
        let base = config.path();
        let broken = staging(root).unwrap().keep();
        fs::write(root.join(PLUGIN), b"broken").unwrap();
        assert!(!startup(root, base).unwrap());
        assert!(browser_pending(root));
        assert!(broken.exists());
        assert_eq!(fs::read(root.join(PLUGIN)).unwrap(), b"broken");
        fs::remove_file(root.join(PLUGIN)).unwrap();
        assert!(!startup(root, base).unwrap());
        assert!(!broken.exists());
    }

    #[test]
    fn gate_and_worker_exclude_restarts_even_before_journaling() {
        let install = tempfile::tempdir().unwrap();
        let config = tempfile::tempdir().unwrap();
        let root = install.path();
        let base = config.path();
        let gate = reserve(base).unwrap();
        assert!(!pending(base).unwrap());
        assert_eq!(startup(root, base), Err("update_busy"));
        assert!(reserve(base).is_err());
        let worker = lock(base).unwrap();
        drop(gate);
        assert_eq!(startup(root, base), Err("update_busy"));
        assert!(reserve(base).is_err());
        drop(worker);
        assert!(!startup(root, base).unwrap());
    }

    #[test]
    fn cleanup_requires_provenance_and_preserves_unknown_and_pending_files() {
        let install = tempfile::tempdir().unwrap();
        let config = tempfile::tempdir().unwrap();
        let root = install.path();
        let base = config.path();
        let old = staging(root).unwrap().keep();
        let before = staging(base).unwrap().keep();
        let foreign = staging(root).unwrap().keep();
        let unrelated = root.join(".fv-update-Abc123");
        fs::create_dir(&unrelated).unwrap();
        fs::write(unrelated.join(RUNNER), "user").unwrap();
        fs::write(foreign.join("update.zip"), "unknown").unwrap();
        fs::write(foreign.join("user.txt"), "user").unwrap();
        fs::write(old.join(RUNNER), "runner").unwrap();
        fs::write(old.join("update.zip"), "obsolete").unwrap();
        fs::write(before.join(DB), "snapshot").unwrap();
        fs::write(base.join(RECORD), "incomplete").unwrap();
        assert!(startup(root, base).is_err());
        assert!(before.join(DB).exists() && old.join(RUNNER).exists());
        remove(&base.join(RECORD)).unwrap();
        assert!(!startup(root, base).unwrap());
        assert!(!old.exists() && !before.exists());
        assert!(foreign.join("user.txt").exists() && foreign.join("update.zip").exists());
        assert!(unrelated.join(RUNNER).exists());
    }

    #[test]
    fn interrupted_browser_swap_restores_original_before_startup() {
        for installed in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let base = root.path();
            let tx = staging(base).unwrap();
            let old = tx.path().join("previous");
            fs::create_dir(&old).unwrap();
            fs::write(
                old.join("manifest.json"),
                include_bytes!("../../browser-extension/public/manifest.json"),
            )
            .unwrap();
            fs::write(old.join("index.html"), b"old").unwrap();
            let target = base.join(LEGACY);
            record(
                &base.join(PLUGIN),
                &BrowserSwap {
                    id: name(tx.path()).unwrap(),
                    target: LEGACY.into(),
                },
            )
            .unwrap();
            if installed {
                fs::create_dir(&target).unwrap();
                fs::write(target.join("index.html"), b"new").unwrap();
            }
            assert!(!startup(base, base).unwrap());
            assert_eq!(fs::read(target.join("index.html")).unwrap(), b"old");
            assert!(!base.join(PLUGIN).exists());
        }
    }
}
