use crate::icon_visual;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri_plugin_sql::{DbInstances, DbPool};

const MAX_BYTES: usize = 1024 * 1024;
static NEXT_LEASE: AtomicU64 = AtomicU64::new(1);
static LEASES: OnceLock<Mutex<HashMap<u64, (PathBuf, String)>>> = OnceLock::new();
fn leases() -> &'static Mutex<HashMap<u64, (PathBuf, String)>> {
    LEASES.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
pub struct StoredIcon {
    pub icon: String,
    pub lease: u64,
    pub replacements: Vec<String>,
}

fn format(bytes: &[u8]) -> Result<(&'static str, &'static str), String> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(("png", "image/png"));
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Ok(("jpg", "image/jpeg"));
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Ok(("gif", "image/gif"));
    }
    if bytes.starts_with(&[0, 0, 1, 0]) {
        return Ok(("ico", "image/x-icon"));
    }
    if bytes.starts_with(b"BM") {
        return Ok(("bmp", "image/bmp"));
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Ok(("webp", "image/webp"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && matches!(&bytes[8..12], b"avif" | b"avis") {
        return Ok(("avif", "image/avif"));
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        let text = text.trim_start_matches('\u{feff}').trim_start();
        if text.starts_with("<svg") || (text.starts_with("<?xml") && text.contains("<svg")) {
            return Ok(("svg", "image/svg+xml"));
        }
    }
    Err("不支持的图标内容格式".into())
}

pub fn is_managed_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let Some(hash) = stem.strip_prefix("icon_") else {
        return false;
    };
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && matches!(
            ext,
            "png" | "jpg" | "gif" | "ico" | "bmp" | "webp" | "avif" | "svg"
        )
}
fn legacy_name(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    let parts: Vec<_> = stem.split('_').collect();
    parts.len() == 3
        && parts[0] == "icon"
        && parts[1].len() == 13
        && parts[1].bytes().all(|b| b.is_ascii_digit())
        && parts[2].len() == 6
        && parts[2].bytes().all(|b| b.is_ascii_alphanumeric())
        && matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "ico" | "webp" | "svg")
}
fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|e| e.to_string())?
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("图标大小必须在 1 MiB 以内".into());
    }
    Ok(bytes)
}
fn data_url(bytes: &[u8]) -> Result<String, String> {
    Ok(format!(
        "data:{};base64,{}",
        format(bytes)?.1,
        B64.encode(bytes)
    ))
}

type VisualEntry = (u64, SystemTime, [u8; 256]);
static VISUAL_INDEX: OnceLock<Mutex<HashMap<PathBuf, HashMap<String, VisualEntry>>>> =
    OnceLock::new();

// The compact index keeps 256 bytes of visual data per asset, not decoded images.
// Call with the lease lock held, so another save/collection cannot remove a match.
fn similar_file(
    root: &Path,
    image: &image::RgbaImage,
    max_bytes: usize,
    selected: &image::RgbaImage,
) -> Result<(Option<String>, Vec<String>), String> {
    let mut indexes = VISUAL_INDEX
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|e| e.to_string())?;
    let index = indexes.entry(root.to_path_buf()).or_default();
    let mut present = HashSet::new();
    let signature = icon_visual::signature(image);
    let mut paths: Vec<_> = fs::read_dir(root)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    paths.sort_by_key(|entry| entry.file_name());
    let mut matches = Vec::new();
    for entry in paths {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_managed_name(&name)
            || !name.ends_with(".png")
            || !entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        present.insert(name.clone());
        let metadata = entry.metadata().map_err(|e| e.to_string())?;
        let stamp = (
            metadata.len(),
            metadata.modified().map_err(|e| e.to_string())?,
        );
        if !index
            .get(&name)
            .is_some_and(|cached| (cached.0, cached.1) == stamp)
        {
            let Ok(bytes) = read_bytes(&entry.path()) else {
                continue;
            };
            let Ok(decoded) = icon_visual::normalize(&bytes) else {
                continue;
            };
            if !icon_visual::sized_png(&bytes)
                || format!("icon_{:x}.png", Sha256::digest(&bytes)) != name
            {
                continue;
            }
            index.insert(
                name.clone(),
                (stamp.0, stamp.1, icon_visual::signature(&decoded)),
            );
        }
        if index
            .get(&name)
            .is_some_and(|cached| icon_visual::candidate(&signature, &cached.2))
        {
            let Ok(bytes) = read_bytes(&entry.path()) else {
                continue;
            };
            if format!("icon_{:x}.png", Sha256::digest(&bytes)) != name {
                index.remove(&name);
                continue;
            }
            let Ok(decoded) = icon_visual::normalize(&bytes) else {
                continue;
            };
            if icon_visual::similar(image, &decoded)
                && (image == selected || icon_visual::similar(selected, &decoded))
            {
                matches.push((metadata.len(), name));
            }
        }
    }
    index.retain(|name, _| present.contains(name));
    matches.sort();
    let best = matches
        .iter()
        .find(|(size, _)| *size <= max_bytes as u64)
        .map(|(_, name)| name.clone());
    let chosen_size = matches
        .iter()
        .find(|(_, name)| Some(name) == best.as_ref())
        .map_or(max_bytes as u64, |(size, _)| *size);
    let replacements = matches
        .into_iter()
        .filter(|(size, name)| *size > chosen_size && Some(name) != best.as_ref())
        .map(|(_, name)| name)
        .collect();
    Ok((best, replacements))
}

fn store_bytes(root: &Path, bytes: &[u8]) -> Result<StoredIcon, String> {
    store_candidates(root, bytes, &[], false)
}

fn store_candidates(
    root: &Path,
    bytes: &[u8],
    candidates: &[String],
    repair: bool,
) -> Result<StoredIcon, String> {
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("图标大小必须在 1 MiB 以内".into());
    }
    let ext = format(bytes)?.0;
    if ext == "svg" || ext == "avif" {
        return Err(format!("ICON_BROWSER_DECODE_REQUIRED:{}", format(bytes)?.1));
    }
    let (selected, mut bytes) = icon_visual::prepare(bytes)?;
    let mut image = selected.clone();
    // Every candidate is compared to the original selection, never to an earlier
    // winner. Normalize in memory; only the final representative may be written.
    let mut seen = HashSet::new();
    for data in candidates {
        if !seen.insert(data) {
            continue;
        }
        let Ok(candidate) = decode_data(data).and_then(|bytes| icon_visual::prepare(&bytes)) else {
            continue;
        };
        if candidate.1.len() < bytes.len() && icon_visual::similar(&selected, &candidate.0) {
            (image, bytes) = candidate;
        }
    }
    let mut icon = format!("icon_{:x}.png", Sha256::digest(&bytes));
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let mut active = leases().lock().map_err(|e| e.to_string())?;
    let lease = NEXT_LEASE.fetch_add(1, Ordering::Relaxed);
    let (existing, replacements) = similar_file(&root, &image, bytes.len(), &selected)?;
    if let Some(existing) = existing {
        icon = existing;
        active.insert(lease, (root, icon.clone()));
        return Ok(StoredIcon {
            icon,
            lease,
            replacements,
        });
    }
    let destination = root.join(&icon);
    let identical =
        destination.exists() && read_bytes(&destination).is_ok_and(|existing| existing == bytes);
    if destination.exists() && !identical && !repair {
        return Err("已有图标缓存内容校验失败".into());
    }
    if !identical {
        let temp = root.join(format!(".{icon}.{}.{lease}.tmp", std::process::id()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|e| e.to_string())?;
            file.write_all(&bytes).map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            drop(file);
            match fs::rename(&temp, &destination) {
                Ok(()) => Ok(()),
                Err(_) if read_bytes(&destination).is_ok_and(|existing| existing == bytes) => {
                    let _ = fs::remove_file(&temp);
                    Ok(())
                }
                Err(error) => Err(error.to_string()),
            }
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result?;
    }
    active.insert(lease, (root, icon.clone()));
    Ok(StoredIcon {
        icon,
        lease,
        replacements,
    })
}

#[tauri::command]
pub async fn store_icon_data(
    root: String,
    data: String,
    candidates: Option<Vec<String>>,
    repair: Option<bool>,
) -> Result<StoredIcon, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_data(&data)?;
        store_candidates(
            Path::new(&root),
            &bytes,
            &candidates.unwrap_or_default(),
            repair.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}
fn decode_data(data: &str) -> Result<Vec<u8>, String> {
    let (header, encoded) = data.split_once(',').ok_or("图标数据无效")?;
    if !header.starts_with("data:image/")
        || !header.ends_with(";base64")
        || encoded.len() > (MAX_BYTES + 2) / 3 * 4
    {
        return Err("图标数据无效或过大".into());
    }
    let bytes = B64.decode(encoded).map_err(|e| e.to_string())?;
    if bytes.is_empty() || bytes.len() > MAX_BYTES {
        return Err("图标大小无效".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub fn release_icon_lease(lease: u64) -> Result<(), String> {
    leases().lock().map_err(|e| e.to_string())?.remove(&lease);
    Ok(())
}
#[tauri::command]
pub fn read_icon_preview(path: String) -> Result<String, String> {
    data_url(&read_bytes(Path::new(&path))?)
}
pub fn read_local_icon_blocking(root: String, icon: String) -> Result<String, String> {
    if !is_managed_name(&icon) {
        return Err("无效的本地图标名称".into());
    }
    let bytes = read_bytes(&Path::new(&root).join(&icon))?;
    if format!("icon_{:x}.{}", Sha256::digest(&bytes), format(&bytes)?.0) != icon {
        return Err("本地图标内容校验失败".into());
    }
    data_url(&bytes)
}

#[tauri::command]
pub async fn read_local_icon(root: String, icon: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_local_icon_blocking(root, icon))
        .await
        .map_err(|e| e.to_string())?
}

fn stale_temporary(entry: &fs::DirEntry, name: &str) -> bool {
    let Some(stem) = name
        .strip_prefix('.')
        .and_then(|name| name.strip_suffix(".tmp"))
    else {
        return false;
    };
    let parts: Vec<_> = stem.rsplitn(3, '.').collect();
    parts.len() == 3
        && parts[0].parse::<u64>().is_ok()
        && parts[1].parse::<u32>().is_ok()
        && is_managed_name(parts[2])
        && entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age.as_secs() > 86400)
}

fn collect_files(root: &Path, referenced: &HashSet<String>) -> Result<Vec<String>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let root = fs::canonicalize(root).map_err(|e| e.to_string())?;
    let active = leases().lock().map_err(|e| e.to_string())?;
    let mut removed = Vec::new();
    for entry in fs::read_dir(&root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if stale_temporary(&entry, &name) {
            fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
            removed.push(name);
            continue;
        }
        if !(is_managed_name(&name) || legacy_name(&name))
            || referenced.contains(&name)
            || active
                .values()
                .any(|(dir, icon)| dir == &root && icon == &name)
        {
            continue;
        }
        fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
        removed.push(name);
    }
    Ok(removed)
}

pub async fn collect_with_pool(
    pool: &sqlx::SqlitePool,
    root: String,
) -> Result<Vec<String>, String> {
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    // Keep the reference snapshot stable until filesystem collection has completed.
    sqlx::query("UPDATE entries SET icon_file = icon_file WHERE id = -1")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    let icons: Vec<String> =
        sqlx::query_scalar("SELECT icon_file FROM entries WHERE icon_file IS NOT NULL")
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    let referenced = icons
        .into_iter()
        .filter(|icon| {
            let value = icon.to_ascii_lowercase();
            !value.starts_with("http://") && !value.starts_with("https://")
        })
        .map(|icon| {
            icon.replace('\\', "/")
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    let removed =
        tauri::async_runtime::spawn_blocking(move || collect_files(Path::new(&root), &referenced))
            .await
            .map_err(|e| e.to_string())??;
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(removed)
}
#[tauri::command]
pub async fn collect_unused_icons(
    db: String,
    root: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<Vec<String>, String> {
    let pool = {
        let pools = instances.0.read().await;
        match pools.get(&db) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            _ => return Err("保险库数据库未加载".into()),
        }
    };
    collect_with_pool(&pool, root).await
}

#[derive(Serialize, Default)]
pub struct NormalizationReport {
    pub updated_entries: u64,
    pub replacements: Vec<(String, String)>,
    pub removed_files: Vec<String>,
    pub errors: Vec<String>,
}

pub async fn normalize_with_pool(
    pool: &sqlx::SqlitePool,
    root: String,
) -> Result<NormalizationReport, String> {
    // No deleted_at filter: trash participates in migration and reference retention.
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT icon_file FROM entries WHERE icon_file IS NOT NULL ORDER BY icon_file",
    )
    .fetch_all(pool)
    .await
    .map_err(|e| e.to_string())?;
    let work_root = root.clone();
    let (prepared, mut report) = tauri::async_runtime::spawn_blocking(move || {
        let mut prepared = Vec::new();
        let mut report = NormalizationReport::default();
        for name in names.into_iter().filter(|name| is_managed_name(name)) {
            let result = read_local_icon_blocking(work_root.clone(), name.clone())
                .and_then(|data| decode_data(&data))
                .and_then(|bytes| store_bytes(Path::new(&work_root), &bytes));
            match result {
                Ok(asset) => prepared.push((name, asset)),
                Err(error) => report.errors.push(format!("{name}: {error}")),
            }
        }
        (prepared, report)
    })
    .await
    .map_err(|e| e.to_string())?;
    let result = async {
        let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
        let mut staged = Vec::new();
        for (old, asset) in &prepared {
            if old == &asset.icon {
                continue;
            }
            let temporary = format!("__icon_migration_{}", asset.lease);
            report.replacements.push((old.clone(), asset.icon.clone()));
            report.updated_entries +=
                sqlx::query("UPDATE entries SET icon_file = ? WHERE icon_file = ?")
                    .bind(&temporary)
                    .bind(old)
                    .execute(&mut *tx)
                    .await
                    .map_err(|e| e.to_string())?
                    .rows_affected();
            staged.push((temporary, asset.icon.clone()));
        }
        // Resolve original references once; do not transitively merge A→B→C.
        for (temporary, target) in staged {
            sqlx::query("UPDATE entries SET icon_file = ? WHERE icon_file = ?")
                .bind(&target)
                .bind(&temporary)
                .execute(&mut *tx)
                .await
                .map_err(|e| e.to_string())?;
        }
        tx.commit().await.map_err(|e| e.to_string())
    }
    .await;
    for (_, asset) in &prepared {
        release_icon_lease(asset.lease)?;
    }
    result?;
    report.removed_files = collect_with_pool(pool, root).await?;
    Ok(report)
}

// Recheck every replacement against the chosen representative; similarity is not transitive.
pub async fn prefer_with_pool(
    pool: &sqlx::SqlitePool,
    root: String,
    icon: String,
    names: Vec<String>,
) -> Result<Vec<(String, String)>, String> {
    let validated = tauri::async_runtime::spawn_blocking(move || {
        if !is_managed_name(&icon) {
            return Err("无效图标名称".to_owned());
        }
        let target = read_bytes(&Path::new(&root).join(&icon))?;
        if !icon_visual::sized_png(&target)
            || format!("icon_{:x}.png", Sha256::digest(&target)) != icon
        {
            return Err("图标内容校验失败".into());
        }
        let image = icon_visual::normalize(&target)?;
        let mut mappings = Vec::new();
        for old in names.into_iter().filter(|name| is_managed_name(name)) {
            let Ok(bytes) = read_bytes(&Path::new(&root).join(&old)) else {
                continue;
            };
            if bytes.len() > target.len()
                && icon_visual::similar(&image, &icon_visual::normalize(&bytes)?)
            {
                mappings.push((old, icon.clone()));
            }
        }
        Ok::<_, String>(mappings)
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    for (old, new) in &validated {
        sqlx::query("UPDATE entries SET icon_file = ? WHERE icon_file = ?")
            .bind(new)
            .bind(old)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(validated)
}
#[tauri::command]
pub async fn prefer_icon_asset(
    db: String,
    root: String,
    icon: String,
    names: Vec<String>,
    instances: tauri::State<'_, DbInstances>,
) -> Result<Vec<(String, String)>, String> {
    let pool = {
        let pools = instances.0.read().await;
        match pools.get(&db) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            _ => return Err("保险库数据库未加载".into()),
        }
    };
    prefer_with_pool(&pool, root, icon, names).await
}

#[tauri::command]
pub async fn normalize_icon_assets(
    db: String,
    root: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<NormalizationReport, String> {
    let pool = {
        let pools = instances.0.read().await;
        match pools.get(&db) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            _ => return Err("保险库数据库未加载".into()),
        }
    };
    normalize_with_pool(&pool, root).await
}

pub async fn commit_recovery_with_pool(
    pool: &sqlx::SqlitePool,
    root: String,
    source: String,
    previous: String,
    file: String,
) -> Result<Vec<i64>, String> {
    read_local_icon_blocking(root.clone(), file.clone())?;
    // A concurrent repair may already have restored the original file.
    if file != previous
        && is_managed_name(&previous)
        && read_local_icon_blocking(root, previous.clone()).is_ok()
    {
        return Ok(Vec::new());
    }
    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    sqlx::query("UPDATE entries SET icon_file=icon_file WHERE id=-1")
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    let ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM entries WHERE icon=? AND icon_file=?")
        .bind(&source)
        .bind(&previous)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    sqlx::query("UPDATE entries SET icon_file=? WHERE icon=? AND icon_file=?")
        .bind(&file)
        .bind(&source)
        .bind(&previous)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    for id in &ids {
        sqlx::query("DELETE FROM app_metadata WHERE key=?")
            .bind(format!("icon_recovery:{id}"))
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(ids)
}

#[tauri::command]
pub async fn commit_icon_recovery(
    db: String,
    root: String,
    source: String,
    previous: String,
    file: String,
    instances: tauri::State<'_, DbInstances>,
) -> Result<Vec<i64>, String> {
    let pool = {
        let pools = instances.0.read().await;
        match pools.get(&db) {
            Some(DbPool::Sqlite(pool)) => pool.clone(),
            _ => return Err("保险库数据库未加载".into()),
        }
    };
    commit_recovery_with_pool(&pool, root, source, previous, file).await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn root() -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "fallvault-icons-test-{}-{}",
            std::process::id(),
            NEXT_LEASE.fetch_add(1, Ordering::Relaxed)
        ));
        assert!(!path.exists());
        fs::create_dir(&path).unwrap();
        path
    }
    fn png(value: u8) -> Vec<u8> {
        // Distinct colors should remain distinct even though the outline is identical.
        let color = if value == 1 {
            [255, 0, 0, 255]
        } else if value == 2 {
            [0, 255, 0, 255]
        } else {
            [0, 0, 255, 255]
        };
        icon_visual::encode(&image::RgbaImage::from_pixel(128, 128, image::Rgba(color))).unwrap()
    }
    fn clean(path: &Path) {
        assert!(path.starts_with(std::env::temp_dir()));
        fs::remove_dir_all(path).unwrap();
    }
    #[test]
    fn icon_assets_deduplicate_and_protect_pending_shared_saves() {
        let root = root();
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(|| store_bytes(&root, &png(1)).unwrap());
            let second = scope.spawn(|| store_bytes(&root, &png(1)).unwrap());
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_eq!(first.icon, second.icon);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        assert!(is_managed_name(&first.icon));
        assert_eq!(
            read_local_icon_blocking(root.to_string_lossy().into(), first.icon.clone()).unwrap(),
            data_url(&icon_visual::encode(&icon_visual::normalize(&png(1)).unwrap()).unwrap())
                .unwrap()
        );
        assert!(collect_files(&root, &HashSet::new()).unwrap().is_empty());
        release_icon_lease(first.lease).unwrap();
        assert!(collect_files(&root, &HashSet::new()).unwrap().is_empty());
        release_icon_lease(second.lease).unwrap();
        assert_eq!(
            collect_files(&root, &HashSet::new()).unwrap(),
            vec![first.icon]
        );
        clean(&root);
    }
    #[test]
    fn icon_assets_gc_retains_trash_and_other_account_references() {
        tauri::async_runtime::block_on(async {
            let root = root();
            let root_text = root.to_string_lossy().into_owned();
            let active = store_bytes(&root, &png(1)).unwrap();
            let trash = store_bytes(&root, &png(2)).unwrap();
            let orphan = store_bytes(&root, &png(3)).unwrap();
            for icon in [&active, &trash, &orphan] {
                release_icon_lease(icon.lease).unwrap();
            }
            fs::write(root.join("keep.txt"), b"unmanaged").unwrap();
            let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
            sqlx::raw_sql("CREATE TABLE entries(id INTEGER PRIMARY KEY, icon_file TEXT, deleted_at TEXT, icon TEXT DEFAULT 'https://example.com/icon');").execute(&pool).await.unwrap();
            for (id, icon, deleted) in [
                (1, &active.icon, None),
                (2, &trash.icon, Some("deleted")),
                (3, &trash.icon, None),
            ] {
                sqlx::query("INSERT INTO entries(id,icon_file,deleted_at) VALUES (?, ?, ?)")
                    .bind(id)
                    .bind(icon)
                    .bind(deleted)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            sqlx::query("INSERT INTO entries(id,icon_file,deleted_at) VALUES (4, ?, NULL)")
                .bind(format!("https://cdn.example/{}", orphan.icon))
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                collect_with_pool(&pool, root_text.clone()).await.unwrap(),
                vec![orphan.icon]
            );
            assert!(root.join(&active.icon).exists() && root.join(&trash.icon).exists());
            sqlx::query("DELETE FROM entries WHERE id=3")
                .execute(&pool)
                .await
                .unwrap();
            assert!(collect_with_pool(&pool, root_text.clone())
                .await
                .unwrap()
                .is_empty());
            sqlx::query("DELETE FROM entries WHERE id=2")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                collect_with_pool(&pool, root_text).await.unwrap(),
                vec![trash.icon]
            );
            assert!(root.join("keep.txt").exists());
            pool.close().await;
            clean(&root);
        });
    }
    #[test]
    fn migrate_real_provider_icons_preserves_trash_and_rolls_back_failed_references() {
        tauri::async_runtime::block_on(async {
            let root = root();
            let root_text = root.to_string_lossy().into_owned();
            let sources: [(&[u8], &str); 3] = [
                (
                    include_bytes!("../tests/fixtures/icons/navicat-horse.png"),
                    "png",
                ),
                (
                    include_bytes!("../tests/fixtures/icons/navicat-google.png"),
                    "png",
                ),
                (
                    include_bytes!("../tests/fixtures/icons/navicat-duck.ico"),
                    "ico",
                ),
            ];
            let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
            sqlx::raw_sql("CREATE TABLE entries(id INTEGER PRIMARY KEY,icon_file TEXT,deleted_at TEXT,icon TEXT DEFAULT 'https://example.com/icon');").execute(&pool).await.unwrap();
            let mut old = Vec::new();
            for (i, (bytes, ext)) in sources.iter().enumerate() {
                let name = format!("icon_{:x}.{ext}", Sha256::digest(bytes));
                fs::write(root.join(&name), bytes).unwrap();
                sqlx::query("INSERT INTO entries(id,icon_file,deleted_at) VALUES (?,?,?)")
                    .bind(i as i64)
                    .bind(&name)
                    .bind(if i == 1 { Some("trash") } else { None })
                    .execute(&pool)
                    .await
                    .unwrap();
                old.push(name);
            }
            // A failed transaction may leave an orphan PNG, but must preserve every old reference/file.
            sqlx::raw_sql("CREATE TRIGGER fail_update BEFORE UPDATE OF icon_file ON entries WHEN NEW.icon_file != OLD.icon_file BEGIN SELECT RAISE(ABORT,'injected migration failure'); END;").execute(&pool).await.unwrap();
            assert!(normalize_with_pool(&pool, root_text.clone()).await.is_err());
            for (i, name) in old.iter().enumerate() {
                let current: String =
                    sqlx::query_scalar("SELECT icon_file FROM entries WHERE id=?")
                        .bind(i as i64)
                        .fetch_one(&pool)
                        .await
                        .unwrap();
                assert_eq!(&current, name);
                assert!(root.join(name).exists());
            }
            sqlx::query("DROP TRIGGER fail_update")
                .execute(&pool)
                .await
                .unwrap();
            let report = normalize_with_pool(&pool, root_text.clone()).await.unwrap();
            assert!(report.errors.is_empty());
            assert_eq!(report.updated_entries, 2);
            let entries: Vec<String> = sqlx::query_scalar("SELECT DISTINCT icon_file FROM entries")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(entries.len(), 1);
            assert!(old
                .iter()
                .filter(|name| !entries.contains(name))
                .all(|name| !root.join(name).exists()));
            assert_eq!(
                entries[0], old[1],
                "the equally clear 3KB Google PNG should be kept"
            );
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
            let image =
                image::load_from_memory(&read_bytes(&root.join(&entries[0])).unwrap()).unwrap();
            assert_eq!((image.width(), image.height()), (128, 128));
            assert!(image.has_alpha());
            assert_eq!(
                normalize_with_pool(&pool, root_text.clone())
                    .await
                    .unwrap()
                    .updated_entries,
                0
            );
            sqlx::query("DELETE FROM entries WHERE deleted_at IS NULL")
                .execute(&pool)
                .await
                .unwrap();
            assert!(collect_with_pool(&pool, root_text.clone())
                .await
                .unwrap()
                .is_empty());
            sqlx::query("DELETE FROM entries")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(collect_with_pool(&pool, root_text).await.unwrap(), entries);
            pool.close().await;
            clean(&root);
        });
    }
    #[test]
    fn smaller_equivalent_save_preserves_palette_and_updates_active_and_trash_atomically() {
        tauri::async_runtime::block_on(async {
            let root = root();
            let text = root.to_string_lossy().into_owned();
            let big = store_bytes(
                &root,
                include_bytes!("../tests/fixtures/icons/navicat-horse.png"),
            )
            .unwrap();
            let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
            sqlx::raw_sql("CREATE TABLE entries(id INTEGER PRIMARY KEY,icon_file TEXT,deleted_at TEXT,icon TEXT DEFAULT 'https://example.com/icon');").execute(&pool).await.unwrap();
            for (id, trash) in [(1, None), (2, Some("trash"))] {
                sqlx::query("INSERT INTO entries(id,icon_file,deleted_at) VALUES (?,?,?)")
                    .bind(id)
                    .bind(&big.icon)
                    .bind(trash)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            let google = include_bytes!("../tests/fixtures/icons/navicat-google.png");
            let small = store_bytes(&root, google).unwrap();
            assert_eq!(
                read_bytes(&root.join(&small.icon)).unwrap().as_slice(),
                google
            );
            assert_eq!(small.replacements, vec![big.icon.clone()]);
            let before: Vec<String> = sqlx::query_scalar("SELECT icon_file FROM entries")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(
                before,
                vec![big.icon.clone(), big.icon.clone()],
                "preparing a smaller file must not mutate account references"
            );
            sqlx::raw_sql("CREATE TRIGGER fail_update BEFORE UPDATE OF icon_file ON entries BEGIN SELECT RAISE(ABORT,'injected failure'); END;").execute(&pool).await.unwrap();
            assert!(prefer_with_pool(
                &pool,
                text.clone(),
                small.icon.clone(),
                small.replacements.clone()
            )
            .await
            .is_err());
            sqlx::query("DROP TRIGGER fail_update")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                prefer_with_pool(
                    &pool,
                    text.clone(),
                    small.icon.clone(),
                    small.replacements.clone()
                )
                .await
                .unwrap(),
                vec![(big.icon.clone(), small.icon.clone())]
            );
            let after: Vec<String> = sqlx::query_scalar("SELECT icon_file FROM entries")
                .fetch_all(&pool)
                .await
                .unwrap();
            assert_eq!(after, vec![small.icon.clone(), small.icon.clone()]);
            let source: String = sqlx::query_scalar("SELECT icon FROM entries LIMIT 1")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(source, "https://example.com/icon");
            release_icon_lease(big.lease).unwrap();
            release_icon_lease(small.lease).unwrap();
            assert_eq!(
                collect_with_pool(&pool, text).await.unwrap(),
                vec![big.icon]
            );
            let reused = store_bytes(
                &root,
                include_bytes!("../tests/fixtures/icons/navicat-horse.png"),
            )
            .unwrap();
            assert_eq!(reused.icon, small.icon);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
            release_icon_lease(reused.lease).unwrap();
            pool.close().await;
            clean(&root);
        });
    }
    fn encoded_data(bytes: &[u8]) -> String {
        format!("data:image/png;base64,{}", B64.encode(bytes))
    }

    #[test]
    fn loaded_candidates_choose_smallest_png_even_when_duck_is_selected_first() {
        let root = self::root();
        let google = include_bytes!("../tests/fixtures/icons/navicat-google.png");
        let horse = include_bytes!("../tests/fixtures/icons/navicat-horse.png");
        let duck = include_bytes!("../tests/fixtures/icons/navicat-duck.ico");
        let candidates = vec![
            encoded_data(horse),
            encoded_data(google),
            encoded_data(duck),
            "https://example.com/never-download".into(),
            "data:image/png;base64,bad".into(),
        ];
        let saved = store_candidates(&root, duck, &candidates, false).unwrap();
        assert_eq!(saved.icon, format!("icon_{:x}.png", Sha256::digest(google)));
        assert_eq!(
            read_bytes(&root.join(&saved.icon)).unwrap().as_slice(),
            google
        );
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            1,
            "only the winning candidate should ever be persisted"
        );
        release_icon_lease(saved.lease).unwrap();
        clean(&root);
        let root = self::root();
        let duck_png = icon_visual::prepare(duck).unwrap().1;
        let horse_png = icon_visual::prepare(horse).unwrap().1;
        assert!(duck.len() > horse.len());
        assert!(
            duck_png.len() < horse_png.len(),
            "compare normalized PNG bytes, not download sizes"
        );
        let saved = store_candidates(&root, horse, &[encoded_data(duck)], false).unwrap();
        assert_eq!(read_bytes(&root.join(&saved.icon)).unwrap(), duck_png);
        release_icon_lease(saved.lease).unwrap();
        clean(&root);
    }

    #[test]
    fn loaded_candidates_reject_recolors_badges_and_blurred_variants() {
        let root = root();
        let original =
            icon_visual::normalize(include_bytes!("../tests/fixtures/icons/navicat-horse.png"))
                .unwrap();
        let mut recolor = original.clone();
        for pixel in recolor.pixels_mut() {
            pixel.0.swap(0, 2);
        }
        let mut badge = original.clone();
        badge.put_pixel(120, 120, image::Rgba([255, 0, 0, 255]));
        let blurred = image::imageops::blur(&original, 2.0);
        for other in [recolor, badge, blurred] {
            assert!(!icon_visual::similar(&original, &other));
            let bytes = icon_visual::encode(&other).unwrap();
            // A much smaller, but visibly different, real Google candidate must not override the selection.
            let saved = store_candidates(
                &root,
                &bytes,
                &[encoded_data(include_bytes!(
                    "../tests/fixtures/icons/navicat-google.png"
                ))],
                false,
            )
            .unwrap();
            let decoded =
                icon_visual::normalize(&read_bytes(&root.join(&saved.icon)).unwrap()).unwrap();
            assert_eq!(decoded, icon_visual::normalize(&bytes).unwrap());
            release_icon_lease(saved.lease).unwrap();
        }
        assert_eq!(fs::read_dir(&root).unwrap().count(), 3);
        clean(&root);
    }
    #[test]
    fn recovery_repairs_corrupt_hash_files_and_keeps_other_sources_and_trash() {
        tauri::async_runtime::block_on(async {
            let root = self::root();
            let text = root.to_string_lossy().into_owned();
            let original = store_bytes(&root, &png(1)).unwrap();
            release_icon_lease(original.lease).unwrap();
            let pool = sqlx::sqlite::SqlitePoolOptions::new()
                .max_connections(1)
                .connect("sqlite::memory:")
                .await
                .unwrap();
            sqlx::raw_sql("CREATE TABLE entries(id INTEGER PRIMARY KEY,icon TEXT,icon_file TEXT,deleted_at TEXT);CREATE TABLE app_metadata(key TEXT PRIMARY KEY,value TEXT);").execute(&pool).await.unwrap();
            for (id, source, trash) in [
                (1, "https://a.example/icon", None),
                (2, "https://a.example/icon", Some("trash")),
                (3, "https://b.example/icon", None),
            ] {
                sqlx::query("INSERT INTO entries VALUES(?,?,?,?)")
                    .bind(id)
                    .bind(source)
                    .bind(&original.icon)
                    .bind(trash)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            fs::write(root.join(&original.icon), b"corrupt").unwrap();
            assert!(read_local_icon_blocking(text.clone(), original.icon.clone()).is_err());
            assert!(store_bytes(&root, &png(1)).is_err());
            let repaired = store_candidates(&root, &png(1), &[], true).unwrap();
            assert_eq!(repaired.icon, original.icon);
            assert_eq!(read_bytes(&root.join(&original.icon)).unwrap(), png(1));
            assert_eq!(
                commit_recovery_with_pool(
                    &pool,
                    text.clone(),
                    "https://a.example/icon".into(),
                    original.icon.clone(),
                    repaired.icon.clone()
                )
                .await
                .unwrap(),
                vec![1, 2]
            );
            release_icon_lease(repaired.lease).unwrap();
            let updated = store_bytes(&root, &png(3)).unwrap();
            assert!(
                commit_recovery_with_pool(
                    &pool,
                    text.clone(),
                    "https://a.example/icon".into(),
                    original.icon.clone(),
                    updated.icon.clone()
                )
                .await
                .unwrap()
                .is_empty(),
                "a concurrently repaired original must remain in use"
            );
            fs::write(root.join(&original.icon), b"corrupt again").unwrap();
            sqlx::raw_sql("CREATE TRIGGER fail_recovery BEFORE UPDATE OF icon_file ON entries WHEN OLD.id=2 BEGIN SELECT RAISE(ABORT,'injected failure');END;").execute(&pool).await.unwrap();
            assert!(commit_recovery_with_pool(
                &pool,
                text.clone(),
                "https://a.example/icon".into(),
                original.icon.clone(),
                updated.icon.clone()
            )
            .await
            .is_err());
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT icon_file FROM entries WHERE id=1")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                original.icon
            );
            sqlx::query("DROP TRIGGER fail_recovery")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                commit_recovery_with_pool(
                    &pool,
                    text.clone(),
                    "https://a.example/icon".into(),
                    original.icon.clone(),
                    updated.icon.clone()
                )
                .await
                .unwrap(),
                vec![1, 2]
            );
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT icon_file FROM entries WHERE id=3")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                original.icon
            );
            assert!(commit_recovery_with_pool(
                &pool,
                text.clone(),
                "https://old.example/icon".into(),
                original.icon.clone(),
                updated.icon.clone()
            )
            .await
            .unwrap()
            .is_empty());
            release_icon_lease(updated.lease).unwrap();
            assert!(collect_with_pool(&pool, text.clone())
                .await
                .unwrap()
                .is_empty());
            sqlx::query("DELETE FROM entries WHERE id IN (1,3)")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                collect_with_pool(&pool, text.clone()).await.unwrap(),
                vec![original.icon]
            );
            assert!(
                root.join(&updated.icon).exists(),
                "trash still references the repaired file"
            );
            sqlx::query("DELETE FROM entries")
                .execute(&pool)
                .await
                .unwrap();
            assert_eq!(
                collect_with_pool(&pool, text).await.unwrap(),
                vec![updated.icon]
            );
            pool.close().await;
            clean(&root);
        });
    }

    #[test]
    fn icon_assets_reject_oversize_invalid_data_and_traversal() {
        let root = root();
        assert!(store_bytes(&root, &vec![0; MAX_BYTES + 1]).is_err());
        assert!(store_bytes(&root, b"<html>bad</html>").is_err());
        assert!(
            read_local_icon_blocking(root.to_string_lossy().into(), "../outside.png".into())
                .is_err()
        );
        assert!(!is_managed_name("icon_123.png"));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        clean(&root);
    }
    #[test]
    fn historical_url_downloads_and_commits_through_real_native_commands() {
        tauri::async_runtime::block_on(async {
            use std::net::TcpListener;
            let root = self::root();
            let text = root.to_string_lossy().into_owned();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let source = format!("http://{}/icon.png", listener.local_addr().unwrap());
            let bytes = png(2);
            let expected = bytes.clone();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = [0u8; 4096];
                socket.read(&mut request).unwrap();
                write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
                socket.write_all(&bytes).unwrap();
            });
            let pool = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
            sqlx::raw_sql("CREATE TABLE entries(id INTEGER PRIMARY KEY,icon TEXT,icon_file TEXT DEFAULT '',deleted_at TEXT);CREATE TABLE app_metadata(key TEXT PRIMARY KEY,value TEXT);").execute(&pool).await.unwrap();
            for (id, trash) in [(1, None), (2, Some("trash"))] {
                sqlx::query("INSERT INTO entries(id,icon,deleted_at) VALUES(?,?,?)")
                    .bind(id)
                    .bind(&source)
                    .bind(trash)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            let data = crate::favicon::fetch_icon_image(source.clone())
                .await
                .unwrap();
            let stored = store_icon_data(text.clone(), data, None, Some(true))
                .await
                .unwrap();
            let ids = commit_recovery_with_pool(
                &pool,
                text.clone(),
                source.clone(),
                String::new(),
                stored.icon.clone(),
            )
            .await
            .unwrap();
            assert_eq!(ids, vec![1, 2]);
            assert_eq!(read_bytes(&root.join(&stored.icon)).unwrap(), expected);
            assert_eq!(
                sqlx::query_scalar::<_, String>("SELECT icon FROM entries WHERE id=1")
                    .fetch_one(&pool)
                    .await
                    .unwrap(),
                source
            );
            release_icon_lease(stored.lease).unwrap();
            assert!(collect_with_pool(&pool, text).await.unwrap().is_empty());
            server.join().unwrap();
            pool.close().await;
            clean(&root);
        });
    }
    #[test]
    fn icon_assets_only_collect_old_owned_temporary_files() {
        let root = root();
        let name = format!("icon_{}.png", "a".repeat(64));
        let old = format!(".{name}.1.1.tmp");
        let fresh = format!(".{name}.1.2.tmp");
        fs::write(root.join(&old), b"partial").unwrap();
        fs::write(root.join(&fresh), b"pending").unwrap();
        fs::write(root.join("other.tmp"), b"unmanaged").unwrap();
        File::options()
            .write(true)
            .open(root.join(&old))
            .unwrap()
            .set_times(
                fs::FileTimes::new().set_modified(
                    std::time::SystemTime::now() - std::time::Duration::from_secs(90000),
                ),
            )
            .unwrap();
        assert_eq!(collect_files(&root, &HashSet::new()).unwrap(), vec![old]);
        assert!(root.join(fresh).exists() && root.join("other.tmp").exists());
        clean(&root);
    }
}
