//! Windows portable releases. GitHub supplies discovery and transport only.
//! The pinned key authenticates the component, stable version and archive.
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{
    blocking::Client,
    header::{HeaderMap, IF_NONE_MATCH},
};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;

#[path = "update_archive.rs"]
mod archive;
#[path = "update_recovery.rs"]
mod recovery;

const REPO: &str = "lingsoulgit/FallVault";
const DESKTOP: &str = env!("CARGO_PKG_VERSION");
const EXE: &str = "fallvault.exe";
const BG: &str = "resources/default-bg.png";
const BROWSER: &str = "FallVault-Browser";
const LEGACY: &str = "FallVault-Browser-0.1.0";
const PUBLIC: &str = include_str!("../update-key.txt");
const MAX: u64 = 100 * 1024 * 1024;
const DISCOVERY_CACHE: &str = "updates-cache.json";
const DISCOVERY_CACHE_TTL: u64 = 6 * 60 * 60;
const INVALID: &str = "invalid_package";
const WRITE: &str = "write_failed";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Component {
    Desktop,
    Browser,
}

impl Component {
    fn asset(self) -> &'static str {
        match self {
            Self::Desktop => "FallVault-windows-x64.zip",
            Self::Browser => "FallVault-Browser.zip",
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Self::Desktop => "desktop-v",
            Self::Browser => "browser-v",
        }
    }
}

fn stable(raw: &str) -> Option<Version> {
    Version::parse(raw)
        .ok()
        .filter(|v| v.pre.is_empty() && v.build.is_empty())
}

#[derive(Clone, Deserialize, Serialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    body: Option<String>,
    assets: Vec<Asset>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Asset {
    name: String,
    id: u64,
}

#[derive(Clone, Serialize)]
pub struct Available {
    version: String,
    notes: String,
    minimum: String,
    latest: String,
    blocked: bool,
    #[serde(skip)]
    commit: String,
    #[serde(skip)]
    package: u64,
    #[serde(skip)]
    signature: u64,
}

#[derive(Clone, Serialize, Default)]
pub struct Catalog {
    desktop: Option<Available>,
    browser: Option<Available>,
}

#[derive(Clone, Deserialize, Serialize)]
struct CachedPage {
    etag: Option<String>,
    releases: Vec<Release>,
}

#[derive(Deserialize, Serialize)]
struct DiscoveryCache {
    fetched_at: u64,
    pages: Vec<CachedPage>,
}

struct DiscoveryPage {
    etag: Option<String>,
    releases: Vec<Release>,
}

// Release notes carry an index hint. The signed ZIP and the tag's commit
// must independently agree with it before any installation.
#[derive(Default)]
struct Releases {
    desktop: Vec<Available>,
    browser: Vec<Available>,
}

impl Releases {
    fn consider(&mut self, release: Release) {
        if release.draft || release.prerelease {
            return;
        }
        let Some(body) = release.body else { return };
        let mut lines = body.lines();
        let Some(header) = lines
            .next()
            .and_then(|s| s.strip_prefix("<!-- FallVault/1 "))
            .and_then(|s| s.strip_suffix(" -->"))
        else {
            return;
        };
        let Some((commit, minimum)) = header.split_once(' ') else {
            return;
        };
        if !archive::valid_commit(commit) || stable(minimum).is_none() {
            return;
        }
        for (kind, slot) in [
            (Component::Desktop, &mut self.desktop),
            (Component::Browser, &mut self.browser),
        ] {
            let Some(version) = release
                .tag_name
                .strip_prefix(kind.prefix())
                .and_then(stable)
            else {
                continue;
            };
            let asset = |name: &str| release.assets.iter().find(|a| a.name == name).map(|a| a.id);
            if let (Some(package), Some(signature)) =
                (asset(kind.asset()), asset(&format!("{}.sig", kind.asset())))
            {
                slot.push(Available {
                    version: version.to_string(),
                    latest: version.to_string(),
                    notes: lines
                        .by_ref()
                        .collect::<Vec<_>>()
                        .join("\n")
                        .trim()
                        .chars()
                        .take(8000)
                        .collect(),
                    minimum: minimum.into(),
                    commit: commit.into(),
                    blocked: false,
                    package,
                    signature,
                });
                break;
            }
        }
    }

    // Only minimums are supported, so taking the highest compatible step
    // can never close a path to a later version. Never downgrade a peer.
    fn plan(self, desktop: &str, browser: Option<&str>, browser_floor: &str) -> Catalog {
        fn step(
            mut rows: Vec<Available>,
            current: Option<&str>,
            peer: Option<&str>,
            floor: &str,
        ) -> Option<Available> {
            rows.sort_by_cached_key(|v| std::cmp::Reverse(stable(&v.version)));
            let mut latest = rows.first()?.clone();
            let newer = |v: &Available| stable(&v.version) > current.and_then(stable);
            if !newer(&latest) {
                return Some(latest);
            }
            if let Some(mut next) = rows.into_iter().find(|v| {
                newer(v)
                    && stable(&v.version) >= stable(floor)
                    && peer.is_none_or(|p| stable(p) >= stable(&v.minimum))
            }) {
                next.latest = latest.version;
                return Some(next);
            }
            latest.blocked = true;
            Some(latest)
        }
        Catalog {
            desktop: step(self.desktop, Some(desktop), browser, "0.0.0"),
            browser: step(self.browser, browser, Some(desktop), browser_floor),
        }
    }
}

fn client() -> Result<Client> {
    Client::builder()
        .https_only(true)
        .user_agent(concat!("FallVault/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|_| "network")
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn rate_limit_error(headers: &HeaderMap) -> String {
    let reset = headers
        .get("x-ratelimit-reset")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .or_else(|| {
            headers
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok())
                .map(|seconds| now_secs().saturating_add(seconds))
        });
    reset.map_or_else(
        || "rate_limit".to_string(),
        |timestamp| format!("rate_limit:{timestamp}"),
    )
}

fn request(
    client: &Client,
    path: &str,
    limit: u64,
    binary: bool,
) -> std::result::Result<Vec<u8>, String> {
    let mut req = client.get(format!("https://api.github.com/repos/{REPO}/{path}"));
    if binary {
        req = req.header("Accept", "application/octet-stream");
    } else {
        req = req
            .header("Accept", "application/vnd.github+json")
            .timeout(Duration::from_secs(20));
    }
    let response = req.send().map_err(|_| "network".to_string())?;
    match response.status().as_u16() {
        200 => (),
        403 | 429 => return Err(rate_limit_error(response.headers())),
        404 => return Err("unavailable".to_string()),
        _ => return Err("network".to_string()),
    }
    let mut bytes = Vec::new();
    response
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "network".to_string())?;
    if bytes.len() as u64 > limit {
        return Err(INVALID.to_string());
    }
    Ok(bytes)
}

fn cache_path() -> std::result::Result<PathBuf, String> {
    Ok(recovery::config()
        .map_err(str::to_string)?
        .join(DISCOVERY_CACHE))
}

fn load_discovery_cache() -> Option<DiscoveryCache> {
    let path = cache_path().ok()?;
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn save_discovery_cache(cache: &DiscoveryCache) {
    let Ok(path) = cache_path() else { return };
    let Some(parent) = path.parent() else { return };
    if fs::create_dir_all(parent).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(cache) else {
        return;
    };
    let _ = fs::write(path, bytes);
}

fn catalog_from_pages(pages: &[CachedPage]) -> std::result::Result<Catalog, String> {
    let mut result = Releases::default();
    for page in pages {
        for release in page.releases.iter().cloned() {
            result.consider(release);
        }
    }
    let browser = current(&root().map_err(str::to_string)?, Component::Browser)
        .ok()
        .flatten();
    Ok(result.plan(
        DESKTOP,
        browser.as_deref(),
        &archive::browser_floor().map_err(str::to_string)?,
    ))
}

fn discovery_page(
    client: &Client,
    path: &str,
    cached: Option<&CachedPage>,
) -> std::result::Result<DiscoveryPage, String> {
    let mut req = client
        .get(format!("https://api.github.com/repos/{REPO}/{path}"))
        .header("Accept", "application/vnd.github+json")
        .timeout(Duration::from_secs(20));
    if let Some(etag) = cached.and_then(|page| page.etag.as_deref()) {
        req = req.header(IF_NONE_MATCH, etag);
    }
    let response = req.send().map_err(|_| "network".to_string())?;
    let etag = response
        .headers()
        .get("etag")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    match response.status().as_u16() {
        200 => {
            let mut bytes = Vec::new();
            response
                .take(8 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "network".to_string())?;
            if bytes.len() > 8 * 1024 * 1024 {
                return Err(INVALID.to_string());
            }
            let releases =
                serde_json::from_slice(&bytes).map_err(|_| "bad_response".to_string())?;
            Ok(DiscoveryPage { etag, releases })
        }
        304 => cached
            .cloned()
            .map(|page| DiscoveryPage {
                etag: page.etag,
                releases: page.releases,
            })
            .ok_or_else(|| "network".to_string()),
        403 | 429 => Err(rate_limit_error(response.headers())),
        404 => Err("unavailable".to_string()),
        _ => Err("network".to_string()),
    }
}

fn discover(force: bool) -> std::result::Result<Catalog, String> {
    let cached = load_discovery_cache();
    let fresh = cached
        .as_ref()
        .is_some_and(|cache| now_secs().saturating_sub(cache.fetched_at) < DISCOVERY_CACHE_TTL);
    if !force && fresh {
        return catalog_from_pages(&cached.unwrap().pages);
    }
    let client = client()?;
    let mut pages = Vec::new();
    for page in 1..=10 {
        let path = format!("releases?per_page=100&page={page}");
        let fetched = discovery_page(
            &client,
            &path,
            cached.as_ref().and_then(|cache| cache.pages.get(page - 1)),
        )?;
        let last = fetched.releases.len() < 100;
        pages.push(CachedPage {
            etag: fetched.etag,
            releases: fetched.releases,
        });
        if last {
            save_discovery_cache(&DiscoveryCache {
                fetched_at: now_secs(),
                pages: pages.clone(),
            });
            return catalog_from_pages(&pages);
        }
    }
    Err("bad_response".to_string())
}

struct Package {
    kind: Component,
    version: String,
    zip: Vec<u8>,
    sig: Vec<u8>,
}

impl Package {
    fn verify(&self, public: &str) -> Result<()> {
        stable(&self.version).ok_or(INVALID)?;
        let message = format!(
            "FallVault/1\n{}{}\n{}\n{:x}",
            self.kind.prefix(),
            self.version,
            self.kind.asset(),
            Sha256::digest(&self.zip)
        );
        let key = STANDARD.decode(public.trim()).map_err(|_| "signature")?;
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
            .verify(message.as_bytes(), &self.sig)
            .map_err(|_| "signature")
    }

    fn extract(&self, dest: &Path) -> Result<archive::Manifest> {
        self.verify(PUBLIC)?;
        extract(self.kind, &self.version, &self.zip, dest)
    }
}

fn allowed(kind: Component, name: &str) -> bool {
    match kind {
        Component::Desktop => matches!(name, EXE | BG),
        Component::Browser => {
            matches!(
                name,
                "manifest.json" | "index.html" | "128x128.png" | "32x32.png"
            ) || name
                .strip_prefix("assets/")
                .and_then(|file| file.rsplit_once('.'))
                .is_some_and(|(stem, ext)| {
                    matches!(ext, "js" | "css")
                        && (stem.starts_with("index-") || stem.starts_with("popup-"))
                        && stem
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                })
        }
    }
}

fn browser_version(dir: &Path) -> Result<String> {
    let file = dir.join("manifest.json");
    if linked(&file).unwrap_or(true)
        || fs::metadata(&file).map_err(|_| "invalid_browser")?.len() > 1024 * 1024
    {
        return Err("invalid_browser");
    }
    let json = fs::read(file).map_err(|_| "invalid_browser")?;
    let manifest: serde_json::Value =
        serde_json::from_slice(&json).map_err(|_| "invalid_browser")?;
    let expected: serde_json::Value =
        serde_json::from_str(include_str!("../../browser-extension/public/manifest.json"))
            .map_err(|_| INVALID)?;
    if manifest["key"] != expected["key"]
        || manifest["name"] != "FallVault"
        || manifest["manifest_version"] != 3
    {
        return Err("invalid_browser");
    }
    manifest["version"]
        .as_str()
        .and_then(stable)
        .map(|v| v.to_string())
        .ok_or("invalid_browser")
}

fn extract(kind: Component, version: &str, bytes: &[u8], dest: &Path) -> Result<archive::Manifest> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| INVALID)?;
    if zip.len() > 100 {
        return Err(INVALID);
    }
    fs::create_dir(dest).map_err(|_| WRITE)?;
    let manifest = archive::manifest(&mut zip, kind, version)?;
    let mut remaining = MAX;
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|_| INVALID)?;
        if entry.name() == "release.json" {
            continue;
        }
        if !entry.is_file()
            || !allowed(kind, entry.name())
            || entry.size() == 0
            || entry.size() > remaining
        {
            return Err(INVALID);
        }
        let hash = manifest.files.get(entry.name()).ok_or(INVALID)?;
        let path = dest.join(entry.name());
        fs::create_dir_all(path.parent().unwrap()).map_err(|_| WRITE)?;
        let mut file = fs::File::create_new(&path).map_err(|_| WRITE)?;
        let expected = entry.size();
        let written =
            std::io::copy(&mut entry.take(expected + 1), &mut file).map_err(|_| INVALID)?;
        if written != expected {
            return Err(INVALID);
        }
        remaining -= written;
        file.sync_all().map_err(|_| WRITE)?;
        drop(file);
        if &archive::hash(&path)? != hash {
            return Err(INVALID);
        }
    }
    match kind {
        Component::Desktop => {
            if !dest.join(BG).is_file() || !dest.join(EXE).is_file() {
                return Err(INVALID);
            }
        }
        Component::Browser => {
            archive::browser_files(dest)?;
            if browser_version(dest)? != version
                || !dest.join("index.html").is_file()
                || !dest.join("assets").is_dir()
                || !dest.join("32x32.png").is_file()
                || !dest.join("128x128.png").is_file()
            {
                return Err(INVALID);
            }
        }
    }
    Ok(manifest)
}

fn root() -> Result<PathBuf> {
    let exe = std::env::current_exe().map_err(|_| WRITE)?;
    Ok(exe.parent().ok_or(WRITE)?.to_owned())
}

fn browser_dir(root: &Path) -> PathBuf {
    let fixed = root.join(BROWSER);
    if !fixed.exists() && root.join(LEGACY).exists() {
        root.join(LEGACY)
    } else {
        fixed
    }
}

fn current(root: &Path, kind: Component) -> Result<Option<String>> {
    match kind {
        Component::Desktop => Ok(Some(DESKTOP.into())),
        Component::Browser => {
            let dir = browser_dir(root);
            if !dir.try_exists().map_err(|_| WRITE)? {
                return Ok(None);
            }
            if linked(&dir)? {
                return Err("invalid_browser");
            }
            browser_version(&dir).map(Some)
        }
    }
}

fn linked(path: &Path) -> Result<bool> {
    use std::os::windows::fs::MetadataExt;
    Ok(fs::symlink_metadata(path)
        .map_err(|_| WRITE)?
        .file_attributes()
        & 0x400
        != 0)
}

fn newer(root: &Path, kind: Component, version: &str) -> Result<()> {
    let target = stable(version).ok_or(INVALID)?;
    if let Some(installed) = current(root, kind)? {
        if target <= stable(&installed).ok_or(INVALID)? {
            return Err("not_newer");
        }
    }
    Ok(())
}

// Swap on the same volume, retaining the original until the new install is healthy.
fn replace(
    old: &Path,
    new: &Path,
    backup: &Path,
    validate: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let existed = old.try_exists().map_err(|_| WRITE)?;
    if existed {
        if linked(old)? {
            return Err(WRITE);
        }
        fs::rename(old, backup).map_err(|_| WRITE)?;
    }
    let moved = fs::rename(new, old).is_ok();
    let result = if moved { validate() } else { Err(WRITE) };
    if result.is_err() {
        if moved {
            fs::rename(old, new).map_err(|_| "rollback_failed")?;
        }
        if existed {
            fs::rename(backup, old).map_err(|_| "rollback_failed")?;
        }
    }
    result
}

fn staging(root: &Path) -> Result<tempfile::TempDir> {
    recovery::owned_stage(root)
}

// A user may have placed unrelated files in the extension directory.
// Never discard them as part of a successful upgrade.
fn check_browser_files(dir: &Path, prefix: &str) -> Result<()> {
    for item in fs::read_dir(dir).map_err(|_| WRITE)? {
        let path = item.map_err(|_| WRITE)?.path();
        let name = format!("{}{}", prefix, path.file_name().unwrap().to_string_lossy());
        if linked(&path)? {
            return Err("invalid_browser");
        }
        if name == "assets" && path.is_dir() {
            check_browser_files(&path, "assets/")?;
        } else if !path.is_file() || !allowed(Component::Browser, &name) {
            return Err("foreign_files");
        }
    }
    Ok(())
}

fn install_browser(root: &Path, package: &Package) -> Result<()> {
    let target = browser_dir(root);
    if target.exists() {
        check_browser_files(&target, "")?;
    }
    let dir = staging(root)?;
    let new = dir.path().join("next");
    let minimum = package.extract(&new)?.minimum_peer;
    archive::compatible(root, package.kind, &package.version, &minimum)
        .map_err(|_| "incompatible")?;
    let outcome = recovery::swap_browser(root, dir.path(), &target, &package.version);
    if outcome == Err("rollback_failed") {
        let _ = dir.keep();
    }
    outcome
}

const RUNNER: &str = "apply.exe";
const FLAG: &str = "--apply-fallvault-release";
const STAGE_ENV: &str = "FALLVAULT_UPDATE_STAGE";

fn launch_runner(root: &Path, package: Option<&Package>) -> Result<()> {
    let stage = staging(root)?;
    let dir = stage.path();
    let runner = dir.join(RUNNER);
    fs::copy(root.join(EXE), &runner).map_err(|_| WRITE)?;
    if let Some(package) = package {
        fs::write(dir.join("update.zip"), &package.zip).map_err(|_| WRITE)?;
        fs::write(dir.join("update.sig"), &package.sig).map_err(|_| WRITE)?;
    }
    let mut child = Command::new(runner)
        .env_remove("FALLVAULT_UPDATE_FAILURE")
        .env_remove(STAGE_ENV)
        .current_dir(dir)
        .arg(FLAG)
        .arg(package.map_or("recover", |p| p.version.as_str()))
        .arg(std::process::id().to_string())
        .spawn()
        .map_err(|_| WRITE)?;
    // Hand off to the worker before dropping the parent's startup gate.
    let pid = child.id().to_string();
    for _ in 0..200 {
        if child.try_wait().map_err(|_| WRITE)?.is_some() {
            return Err(WRITE);
        }
        if fs::read_to_string(dir.join("held")).ok().as_ref() == Some(&pid) {
            let _ = stage.keep();
            return Ok(());
        }
        thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("update_busy")
}

fn stage_name(name: &str) -> bool {
    name.strip_prefix(".fv-update-")
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}

fn wait_for_start(root: &Path, stage: &Path) -> Result<()> {
    let mut child = Command::new(root.join(EXE))
        .current_dir(root)
        .env(STAGE_ENV, stage.file_name().unwrap())
        .spawn()
        .map_err(|_| "startup_failed")?;
    let expected = child.id().to_string();
    for _ in 0..450 {
        thread::sleep(Duration::from_millis(100));
        if child.try_wait().ok().flatten().is_some() {
            return Err("startup_failed");
        }
        if fs::read_to_string(stage.join("failed")).ok().as_ref() == Some(&expected) {
            break;
        }
        if fs::read_to_string(stage.join("ready")).ok().as_ref() == Some(&expected) {
            return Ok(());
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("startup_failed")
}

fn switch_desktop(
    root: &Path,
    base: &Path,
    runner: &Path,
    package: &Package,
    validate: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let tx = staging(root)?;
    let new = tx.path().join("next");
    let minimum = package.extract(&new)?.minimum_peer;
    archive::compatible(root, package.kind, &package.version, &minimum)
        .map_err(|_| "incompatible")?;
    let resources = root.join("resources");
    fs::create_dir_all(&resources).map_err(|_| WRITE)?;
    if linked(&resources)? {
        return Err(WRITE);
    }
    recovery::begin(root, base, runner)?;
    let result = (|| {
        recovery::atomic_copy(&new.join(BG), &root.join(BG))?;
        recovery::atomic_copy(&new.join(EXE), &root.join(EXE))?;
        validate()?;
        recovery::finish(root, base, false)
    })();
    if result.is_err() {
        recovery::finish(root, base, true).map_err(|_| "rollback_failed")?;
    }
    result
}

fn run_helper() -> Result<()> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::Threading::{OpenProcess, WaitForSingleObject},
    };
    let me = std::env::current_exe().map_err(|_| WRITE)?;
    let dir = me.parent().ok_or(WRITE)?;
    let root = dir.parent().ok_or(WRITE)?;
    if me.file_name().and_then(|s| s.to_str()) != Some(RUNNER)
        || !dir
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(stage_name)
        || linked(dir)?
        || linked(&root.join(EXE))?
    {
        return Err(WRITE);
    }
    let mut args = std::env::args().skip(2);
    let version = args.next().ok_or(INVALID)?;
    let pid = args
        .next()
        .and_then(|v| v.parse::<u32>().ok())
        .ok_or(INVALID)?;
    let base = recovery::config()?;
    let worker = recovery::lock(&base)?;
    fs::write(dir.join("held"), std::process::id().to_string()).map_err(|_| WRITE)?;
    // Wait for Tauri and its database connections to close before replacing files.
    unsafe {
        let handle = OpenProcess(0x00100000, 0, pid);
        if handle != 0 {
            let wait = WaitForSingleObject(handle, 30000);
            CloseHandle(handle);
            if wait != 0 {
                return Err(WRITE);
            }
        }
    }
    if fs::read(&me).map_err(|_| WRITE)? != fs::read(root.join(EXE)).map_err(|_| WRITE)? {
        return Err(WRITE);
    }
    let outcome = (|| {
        if version == "recover" {
            recovery::finish(root, &base, true).map_err(|_| "rollback_failed")?;
            return Err("interrupted");
        }
        newer(root, Component::Desktop, &version)?;
        let package = Package {
            kind: Component::Desktop,
            version,
            zip: fs::read(dir.join("update.zip")).map_err(|_| WRITE)?,
            sig: fs::read(dir.join("update.sig")).map_err(|_| WRITE)?,
        };
        switch_desktop(root, &base, dir, &package, || wait_for_start(root, dir))
    })();
    if let Err(reason) = outcome {
        if recovery::pending(&base)? {
            return Err("rollback_failed");
        }
        drop(worker);
        Command::new(root.join(EXE))
            .current_dir(root)
            .env(STAGE_ENV, dir.file_name().unwrap())
            .env("FALLVAULT_UPDATE_FAILURE", reason)
            .spawn()
            .map_err(|_| WRITE)?;
    }
    outcome
}

pub fn recovery_required() -> bool {
    let Ok(base) = root() else { return true };
    if base.ends_with("target/release") || base.ends_with("target/debug") {
        return false;
    }
    match recovery::config().and_then(|config| recovery::startup(&base, &config)) {
        Ok(handled) => handled,
        Err("update_busy") => true,
        Err(_) => {
            // Never open the vault after a partial rollback.
            use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR};
            let msg:Vec<u16>="更新恢复未完成。请关闭其他 FallVault 进程，检查安装目录权限与磁盘空间后重新启动。请保留原目录和备份。\0".encode_utf16().collect();
            unsafe {
                MessageBoxW(0, msg.as_ptr(), windows_sys::w!("FallVault"), MB_ICONERROR);
            }
            true
        }
    }
}

pub fn is_helper() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(FLAG)) {
        return false;
    }
    if let Err(code) = run_helper() {
        eprintln!("FallVault update: {code}");
    }
    true
}

// Only the main WebView signals readiness after opening the database.
#[tauri::command]
pub async fn update_ready(window: tauri::WebviewWindow, success: bool) -> Result<Option<String>> {
    if window.label() != "main" {
        return Err("window");
    }
    let Ok(name) = std::env::var(STAGE_ENV) else {
        return Ok(None);
    };
    if !stage_name(&name) {
        return Err(INVALID);
    }
    let dir = root()?.join(name);
    let config = recovery::config()?;
    // The WebView may reload after its original stage has been cleaned up.
    if !dir.try_exists().map_err(|_| WRITE)? && !recovery::pending(&config)? {
        return Ok(None);
    }
    if linked(&dir)? {
        return Err(WRITE);
    }
    if !success {
        if !recovery::pending(&config)? {
            return Ok(None);
        }
        fs::write(dir.join("failed"), std::process::id().to_string()).map_err(|_| WRITE)?;
        return Ok(Some("rolling_back".into()));
    }
    fs::write(dir.join("ready"), std::process::id().to_string()).map_err(|_| WRITE)?;
    // Keep login blocked until the helper has durably committed the migration.
    for _ in 0..200 {
        if !recovery::pending(&config)? {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if recovery::pending(&config)? {
        return Err("rollback_failed");
    }
    thread::spawn(move || {
        for _ in 0..60 {
            thread::sleep(Duration::from_millis(500));
            if fs::remove_file(dir.join(RUNNER)).is_ok() {
                for file in [
                    "ready",
                    "failed",
                    "held",
                    "update.sig",
                    "update.zip",
                    ".fv-owner",
                ] {
                    let _ = fs::remove_file(dir.join(file));
                }
                let _ = fs::remove_dir(dir);
                break;
            }
        }
    });
    Ok(std::env::var("FALLVAULT_UPDATE_FAILURE").ok())
}

#[derive(Default)]
pub struct Updates {
    catalog: Mutex<Catalog>,
    prepared: Mutex<Option<(Package, fs::File)>>,
}

#[tauri::command]
pub fn installed_versions() -> Result<serde_json::Value> {
    let base = root()?;
    let browser = if recovery::browser_pending(&base) {
        Err("browser_recovery")
    } else {
        current(&base, Component::Browser)
    };
    Ok(serde_json::json!({
        "desktop":DESKTOP, "browser":browser.as_ref().ok().and_then(|v|v.as_ref()),
        "browserError":browser.err(), "directory":browser_dir(&base),
    }))
}

#[tauri::command]
pub async fn check_updates(
    app: tauri::AppHandle,
    force: bool,
) -> std::result::Result<Catalog, String> {
    let catalog = tauri::async_runtime::spawn_blocking(move || discover(force))
        .await
        .map_err(|_| "network".to_string())??;
    *app.state::<Updates>().catalog.lock().unwrap() = catalog.clone();
    Ok(catalog)
}

#[tauri::command]
pub async fn prepare_update(
    window: tauri::WebviewWindow,
    component: Component,
    version: String,
) -> std::result::Result<(), String> {
    if window.label() != "main" {
        return Err("window".into());
    }
    let root = root()?;
    if root.ends_with("target/release")
        || root.ends_with("target/debug")
        || !std::env::current_exe().is_ok_and(|p| p == root.join(EXE))
    {
        return Err("build_directory".into());
    }
    let gate = recovery::reserve(&recovery::config()?)?;
    if component == Component::Browser && recovery::browser_pending(&root) {
        return Err("browser_recovery".into());
    }
    newer(&root, component, &version)?;
    let state = window.state::<Updates>();
    let selected = {
        let catalog = state.catalog.lock().unwrap();
        match component {
            Component::Desktop => catalog.desktop.clone(),
            Component::Browser => catalog.browser.clone(),
        }
    }
    .filter(|r| !r.blocked && r.version == version)
    .ok_or("unavailable")?;
    let package =
        tauri::async_runtime::spawn_blocking(move || -> std::result::Result<Package, String> {
            let client = client()?;
            let tag = format!("{}{}", component.prefix(), version);
            let info = request(&client, &format!("commits/{tag}"), 8 * 1024 * 1024, false)?;
            let remote: serde_json::Value =
                serde_json::from_slice(&info).map_err(|_| "bad_response")?;
            if remote["sha"].as_str() != Some(selected.commit.as_str()) {
                return Err("release_mismatch".into());
            }
            let sig = request(
                &client,
                &format!("releases/assets/{}", selected.signature),
                64,
                true,
            )?;
            let zip = request(
                &client,
                &format!("releases/assets/{}", selected.package),
                MAX,
                true,
            )?;
            let package = Package {
                kind: component,
                version,
                zip,
                sig,
            };
            let scratch = staging(&root)?;
            let metadata = package.extract(&scratch.path().join("inspect"))?;
            metadata.check_release(&selected.commit, &selected.minimum)?;
            archive::compatible(&root, component, &package.version, &metadata.minimum_peer)?;
            Ok(package)
        })
        .await
        .map_err(|_| "network")??;
    *state.prepared.lock().unwrap() = Some((package, gate));
    Ok(())
}

#[tauri::command]
pub fn discard_update(window: tauri::WebviewWindow) -> Result<()> {
    if window.label() != "main" {
        return Err("window");
    }
    window.state::<Updates>().prepared.lock().unwrap().take();
    Ok(())
}

#[tauri::command]
pub async fn install_update(
    window: tauri::WebviewWindow,
    component: Component,
    version: String,
) -> Result<()> {
    if window.label() != "main" {
        return Err("window");
    }
    let state = window.state::<Updates>();
    let (package, gate) = state
        .prepared
        .lock()
        .unwrap()
        .take()
        .filter(|(p, _)| p.kind == component && p.version == version)
        .ok_or(INVALID)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<()> {
        let _gate = gate;
        let root = root()?;
        newer(&root, component, &package.version)?;
        match component {
            Component::Browser => {
                let _guard = recovery::lock(&recovery::config()?)?;
                if recovery::browser_pending(&root) {
                    return Err("browser_recovery");
                }
                install_browser(&root, &package)
            }
            Component::Desktop => launch_runner(&root, Some(&package)),
        }
    })
    .await
    .map_err(|_| WRITE)??;
    if component == Component::Desktop {
        window.app_handle().exit(0);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn release(tag: &str) -> Release {
        let name = if tag.starts_with("browser-") {
            Component::Browser.asset()
        } else {
            Component::Desktop.asset()
        };
        serde_json::from_value(serde_json::json!({
            "tag_name":tag,"draft":false,"prerelease":false,"body":"<!-- FallVault/1 0123456789012345678901234567890123456789 0.0.0 -->\nNotes",
            "assets":[{"name":name,"id":1},{"name":format!("{name}.sig"),"id":2}]
        }))
        .unwrap()
    }

    #[test]
    fn rate_limit_error_keeps_github_recovery_timestamp() {
        let mut headers = HeaderMap::new();
        headers.insert("x-ratelimit-reset", "1700000000".parse().unwrap());
        assert_eq!(rate_limit_error(&headers), "rate_limit:1700000000");
    }

    #[test]
    fn discovery_cache_round_trips_etag_and_release_rows() {
        let cache = DiscoveryCache {
            fetched_at: 1700000000,
            pages: vec![CachedPage {
                etag: Some("\"release-etag\"".into()),
                releases: vec![release("desktop-v1.1.10")],
            }],
        };
        let encoded = serde_json::to_vec(&cache).unwrap();
        let decoded: DiscoveryCache = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded.fetched_at, cache.fetched_at);
        assert_eq!(decoded.pages[0].etag, cache.pages[0].etag);
        assert_eq!(decoded.pages[0].releases[0].tag_name, "desktop-v1.1.10");
    }
    #[test]
    #[ignore = "read-only GitHub Releases connectivity check"]
    fn public_releases() {
        let catalog = discover(true).unwrap();
        println!(
            "desktop={:?} browser={:?}",
            catalog.desktop.map(|v| v.version),
            catalog.browser.map(|v| v.version)
        );
    }

    #[test]
    fn separate_channels_and_stable_version_order() {
        let mut all = Releases::default();
        for tag in [
            "desktop-v1.1.10",
            "browser-v0.2.0",
            "desktop-v1.1.9",
            "v8.0.0",
            "desktop-v1.2.0-rc.1",
            "browser-v0.3.0+dev",
            "browser-v1.0",
        ] {
            all.consider(release(tag));
        }
        let mut broken = release("desktop-v9.0.0");
        broken.assets.pop();
        all.consider(broken);
        let mut draft = release("browser-v7.0.0");
        draft.draft = true;
        all.consider(draft);
        let mut beta = release("browser-v5.0.0");
        beta.prerelease = true;
        all.consider(beta);
        let all = all.plan(DESKTOP, None, "0.1.0");
        assert_eq!(all.desktop.unwrap().version, "1.1.10");
        assert_eq!(all.browser.unwrap().version, "0.2.0");
    }

    #[test]
    fn multi_step_plan_advances_each_component_without_downgrading() {
        fn index() -> Releases {
            let mut releases = Releases::default();
            for (tag, peer) in [
                ("desktop-v3.0.0", "2.0.0"),
                ("browser-v3.0.0", "3.0.0"),
                ("desktop-v2.0.0", "1.0.0"),
                ("browser-v2.0.0", "2.0.0"),
                ("desktop-v1.5.0", "1.0.0"),
            ] {
                let mut entry = release(tag);
                entry.body = Some(format!(
                    "<!-- FallVault/1 {} {peer} -->\r\nNotes",
                    "a".repeat(40)
                ));
                releases.consider(entry);
            }
            releases
        }
        let step = index().plan("1.0.0", Some("1.0.0"), "1.0.0");
        let d = step.desktop.unwrap();
        assert_eq!(
            (d.version.as_str(), d.latest.as_str(), d.notes.as_str()),
            ("2.0.0", "3.0.0", "Notes")
        );
        assert!(!d.blocked && step.browser.unwrap().blocked);
        let step = index().plan("2.0.0", Some("1.0.0"), "1.0.0");
        assert!(step.desktop.unwrap().blocked);
        assert_eq!(step.browser.unwrap().version, "2.0.0");
        let step = index().plan("2.0.0", Some("2.0.0"), "1.0.0");
        assert!(!step.desktop.unwrap().blocked);
        let step = index().plan("3.0.0", Some("2.0.0"), "2.0.0");
        assert_eq!(step.browser.unwrap().version, "3.0.0");
        let step = index().plan("1.0.0", None, "1.0.0");
        assert_eq!(step.desktop.unwrap().version, "3.0.0");
        assert!(
            index()
                .plan("1.0.0", Some("0.9.0"), "0.1.0")
                .desktop
                .unwrap()
                .blocked
        );
    }

    #[test]
    fn no_release_for_local_or_missing_index_metadata() {
        for body in [
            "no metadata",
            "<!-- FallVault/1 local 0.1.0 -->",
            "<!-- FallVault/1 0000000000000000000000000000000000000000 0.1.0 -->",
        ] {
            let mut entry = release("desktop-v2.0.0");
            entry.body = Some(body.to_string());
            let mut releases = Releases::default();
            releases.consider(entry);
            assert!(releases.desktop.is_empty());
        }
    }

    #[test]
    fn signature_binds_component_tag_and_payload() {
        use ring::{
            rand::SystemRandom,
            signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
        };
        let rng = SystemRandom::new();
        let alg = &ECDSA_P256_SHA256_FIXED_SIGNING;
        let secret = EcdsaKeyPair::generate_pkcs8(alg, &rng).unwrap();
        let key = EcdsaKeyPair::from_pkcs8(alg, secret.as_ref(), &rng).unwrap();
        let public = STANDARD.encode(key.public_key());
        let mut pkg = Package {
            kind: Component::Browser,
            version: "1.2.3".into(),
            zip: vec![1, 2, 3],
            sig: vec![],
        };
        let msg = format!(
            "FallVault/1\nbrowser-v1.2.3\nFallVault-Browser.zip\n{:x}",
            Sha256::digest(&pkg.zip)
        );
        pkg.sig = key.sign(&rng, msg.as_bytes()).unwrap().as_ref().to_vec();
        pkg.verify(&public).unwrap();
        assert!(pkg.verify(PUBLIC).is_err());
        pkg.kind = Component::Desktop;
        assert!(pkg.verify(&public).is_err());
        pkg.kind = Component::Browser;
        pkg.version = "1.2.4".into();
        assert!(pkg.verify(&public).is_err());
        pkg.version = "1.2.3".into();
        pkg.zip[0] = 4;
        assert!(pkg.verify(&public).is_err());
    }

    fn fixture(names: &[&str]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for name in names {
            writer
                .start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"test").unwrap();
        }
        writer.finish().unwrap().into_inner()
    }
    #[test]
    fn extraction_rejects_traversal_foreign_files_and_incomplete_packages() {
        for bad in [
            "../escape",
            "C:/data",
            "assets/../../a.js",
            "assets/index-x.js:extra",
            "data/fallvault.db",
            r"..\file",
            "fallvault.exe",
        ] {
            assert!(!allowed(Component::Browser, bad));
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        assert!(extract(
            Component::Desktop,
            DESKTOP,
            &fixture(&["../escape"]),
            &path.join("one")
        )
        .is_err());
        assert!(!path.join("escape").exists());
        assert!(extract(
            Component::Desktop,
            DESKTOP,
            &fixture(&[EXE]),
            &path.join("two")
        )
        .is_err());
        assert!(extract(
            Component::Browser,
            "0.1.0",
            &fixture(&["manifest.json"]),
            &path.join("three")
        )
        .is_err());
    }

    #[test]
    fn swap_restores_old_files_if_install_or_validation_fails() {
        let dir = tempfile::tempdir().unwrap();
        let file = |name: &str| dir.path().join(name);
        fs::write(file("old"), b"old").unwrap();
        assert!(replace(&file("old"), &file("missing"), &file("bak"), || Ok(())).is_err());
        assert_eq!(fs::read(file("old")).unwrap(), b"old");
        fs::write(file("new"), b"new").unwrap();
        assert_eq!(
            replace(&file("old"), &file("new"), &file("bak"), || Err(
                "startup_failed"
            )),
            Err("startup_failed")
        );
        assert_eq!(fs::read(file("old")).unwrap(), b"old");
        replace(&file("old"), &file("new"), &file("bak"), || Ok(())).unwrap();
        assert_eq!(fs::read(file("old")).unwrap(), b"new");
    }

    #[test]
    fn local_versions_respect_legacy_browser_path_and_refuse_downgrades() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(browser_dir(root), root.join(BROWSER));
        assert_eq!(current(root, Component::Browser).unwrap(), None);
        assert!(newer(root, Component::Desktop, DESKTOP).is_err());
        assert!(newer(root, Component::Desktop, "1.0.0").is_err());
        let old = root.join(LEGACY);
        fs::create_dir(&old).unwrap();
        assert_eq!(browser_dir(root), old);
        let manifest = include_bytes!("../../browser-extension/public/manifest.json");
        fs::write(old.join("manifest.json"), manifest).unwrap();
        assert!(current(root, Component::Browser).unwrap().is_some());
        fs::write(old.join("personal.txt"), "unrelated").unwrap();
        assert!(check_browser_files(&old, "").is_err());
        fs::write(old.join("manifest.json"), b"{}").unwrap();
        assert!(current(root, Component::Browser).is_err());
    }

    fn signed(kind: Component, version: &str) -> Package {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../dist-releases")
            .join(format!("{}{version}", kind.prefix()));
        Package {
            kind,
            version: version.into(),
            zip: fs::read(path.join(kind.asset())).unwrap(),
            sig: fs::read(path.join(format!("{}.sig", kind.asset()))).unwrap(),
        }
    }

    #[test]
    #[ignore = "requires locally signed browser release"]
    fn signed_extension_install() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let version: serde_json::Value =
            serde_json::from_str(include_str!("../../browser-extension/public/manifest.json"))
                .unwrap();
        let pkg = signed(Component::Browser, version["version"].as_str().unwrap());
        install_browser(root, &pkg).unwrap();
        let old = root.join(LEGACY);
        fs::rename(root.join(BROWSER), &old).unwrap();
        fs::write(old.join("assets/index-obsolete.js"), "old").unwrap();
        install_browser(root, &pkg).unwrap();
        assert!(!old.join("assets/index-obsolete.js").exists());
        assert_eq!(browser_version(&old).unwrap(), pkg.version);
        assert!(old.join("index.html").is_file());
    }

    #[test]
    #[ignore = "requires locally signed desktop release"]
    fn signed_desktop_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let pkg = signed(Component::Desktop, DESKTOP);
        let config = tempfile::tempdir().unwrap();
        let base = config.path();
        let runner = staging(root).unwrap();
        recovery::tests::seed(base);
        fs::create_dir(root.join("resources")).unwrap();
        fs::write(root.join(BG), b"old bg").unwrap();
        fs::write(root.join(EXE), b"original").unwrap();
        fs::write(root.join("fallvault.db"), b"untouched").unwrap();
        assert_eq!(
            switch_desktop(root, base, runner.path(), &pkg, || {
                recovery::tests::migrate(base);
                Err("startup_failed")
            }),
            Err("startup_failed")
        );
        assert_eq!(fs::read(root.join(EXE)).unwrap(), b"original");
        assert_eq!(fs::read(root.join(BG)).unwrap(), b"old bg");
        recovery::tests::assert_original(base);
        switch_desktop(root, base, runner.path(), &pkg, || Ok(())).unwrap();
        assert!(fs::read(root.join(EXE)).unwrap().starts_with(b"MZ"));
        assert_eq!(fs::read(root.join("fallvault.db")).unwrap(), b"untouched");
    }
}
