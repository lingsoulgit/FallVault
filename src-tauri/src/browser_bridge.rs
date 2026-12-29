//! Windows Native Messaging uses this same executable in a one-shot stdio mode.
//! Only the already-running main window has access to the unlocked vault.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs,
    io::{self, Read, Write},
    os::windows::{ffi::OsStringExt, io::AsRawHandle},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    sync::oneshot,
    time::timeout,
};
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{
        Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
        Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

const HOST: &str = "com.fall.fallvault";
const EXTENSION: &str = "chrome-extension://cfcajlnngcojmncfhjjcmhpbgmageaob/";
const REQUEST_LIMIT: usize = 16 * 1024;
const RESPONSE_LIMIT: usize = 1024 * 1024;
// Native Messaging is registered by browser family, so every profile/window
// launched by these Chromium-family browsers can use the same host.
const BROWSERS: [&str; 8] = [
    r"Google\Chrome",
    r"Google\Chrome Beta",
    r"Google\Chrome Dev",
    r"Google\Chrome SxS",
    r"Microsoft\Edge",
    r"Microsoft\Edge Beta",
    r"Microsoft\Edge Dev",
    r"Chromium",
];

fn pipe_name() -> String {
    let path = std::env::current_exe().expect("executable path");
    let hash = Sha256::digest(path.as_os_str().as_encoded_bytes());
    format!(r"\\.\pipe\FallVault-{:x}", hash)
}

fn same_executable(pipe: &impl AsRawHandle, server: bool) -> bool {
    let mut pid = 0;
    let handle = pipe.as_raw_handle() as isize;
    // Check both endpoints before passing a token or any credentials over the pipe.
    unsafe {
        let ok = if server {
            GetNamedPipeServerProcessId(handle, &mut pid)
        } else {
            GetNamedPipeClientProcessId(handle, &mut pid)
        };
        if ok == 0 {
            return false;
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process == 0 {
            return false;
        }
        let mut name = vec![0u16; 32768];
        let mut len = name.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut len);
        CloseHandle(process);
        ok != 0
            && std::env::current_exe()
                .is_ok_and(|path| path.as_os_str() == OsString::from_wide(&name[..len as usize]))
    }
}

fn read_request(mut input: impl Read) -> io::Result<Vec<u8>> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix)?;
    let length = u32::from_le_bytes(prefix) as usize;
    if !(1..=REQUEST_LIMIT).contains(&length) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut request = vec![0; length];
    input.read_exact(&mut request)?;
    Ok(request)
}

async fn forward(request: Vec<u8>) -> io::Result<Vec<u8>> {
    let mut pipe = ClientOptions::new().open(pipe_name())?;
    if !same_executable(&pipe, true) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    pipe.write_u32_le(request.len() as u32).await?;
    pipe.write_all(&request).await?;
    let len = pipe.read_u32_le().await? as usize;
    if len > RESPONSE_LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut response = vec![0; len];
    pipe.read_exact(&mut response).await?;
    // Let the server know it can safely close the pipe.
    pipe.write_u8(1).await?;
    Ok(response)
}

pub fn run_if_host() -> bool {
    let Some(origin) = std::env::args_os().nth(1) else {
        return false;
    };
    if !origin.to_string_lossy().starts_with("chrome-extension://") {
        return false;
    }
    if origin != EXTENSION {
        return true;
    }
    let Ok(request) = read_request(io::stdin().lock()) else {
        return true;
    };
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()
        .and_then(|rt| {
            rt.block_on(async {
                timeout(Duration::from_secs(9), forward(request))
                    .await
                    .ok()?
                    .ok()
            })
        })
        .unwrap_or_else(|| br#"{"error":"offline"}"#.to_vec());
    let mut output = io::stdout().lock();
    let _ = output
        .write_all(&(result.len() as u32).to_le_bytes())
        .and_then(|_| output.write_all(&result))
        .and_then(|_| output.flush());
    true
}

fn manifest() -> io::Result<Value> {
    Ok(json!({
        "name": HOST, "description": "FallVault", "type": "stdio",
        "path": std::env::current_exe()?, "allowed_origins": [EXTENSION]
    }))
}

fn read_pair_hashes(auth: &PathBuf) -> io::Result<Vec<Vec<u8>>> {
    let bytes = match fs::read(auth) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    if bytes.len() % 32 != 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes.chunks_exact(32).map(|hash| hash.to_vec()).collect())
}

fn write_pair_hashes(auth: &PathBuf, hashes: &[Vec<u8>]) -> io::Result<()> {
    let mut bytes = Vec::with_capacity(hashes.len() * 32);
    for hash in hashes {
        if hash.len() != 32 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        bytes.extend_from_slice(hash);
    }
    fs::write(auth, bytes)
}

fn pairing_id(hash: &[u8]) -> String {
    hash[..6].iter().map(|byte| format!("{byte:02X}")).collect()
}

fn pairing_records_path(dir: &std::path::Path) -> PathBuf {
    dir.join("browser-pairings.json")
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |value| value.as_secs())
}

fn hash_hex(hash: &[u8]) -> String {
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn read_pairing_records(dir: &std::path::Path) -> io::Result<Vec<Value>> {
    let file = pairing_records_path(dir);
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    serde_json::from_slice(&bytes).map_err(|_| io::ErrorKind::InvalidData.into())
}

fn write_pairing_records(dir: &std::path::Path, records: &[Value]) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let file = pairing_records_path(dir);
    let bytes = serde_json::to_vec_pretty(records).map_err(|_| io::ErrorKind::InvalidData)?;
    fs::write(file, bytes)
}

fn update_pairing_record(
    dir: &std::path::Path,
    hash: &[u8],
    client: Option<&Value>,
) -> io::Result<()> {
    let id = pairing_id(hash);
    let hash = hash_hex(hash);
    let now = now_seconds();
    let browser = client
        .and_then(|value| value.get("browser"))
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("未知浏览器");
    let mut records = read_pairing_records(dir)?;
    if let Some(record) = records.iter_mut().find(|record| record["hash"] == hash) {
        record["browser"] = json!(browser);
        record["lastSeenAt"] = json!(now);
        record["status"] = json!("connected");
    } else {
        records.push(json!({
            "id": id,
            "hash": hash,
            "browser": browser,
            "createdAt": now,
            "lastSeenAt": now,
            "status": "connected"
        }));
    }
    write_pairing_records(dir, &records)
}

fn remove_pairing_record(dir: &std::path::Path, id: &str) -> io::Result<()> {
    let mut records = read_pairing_records(dir)?;
    records.retain(|record| record["id"].as_str() != Some(id));
    write_pairing_records(dir, &records)
}

fn pairing_records_for(dir: &std::path::Path, hashes: &[Vec<u8>]) -> io::Result<Vec<Value>> {
    let saved = read_pairing_records(dir)?;
    Ok(hashes
        .iter()
        .map(|hash| {
            let id = pairing_id(hash);
            saved
                .iter()
                .find(|record| record["hash"] == hash_hex(hash))
                .cloned()
                .unwrap_or_else(|| json!({ "id": id, "status": "unknown" }))
        })
        .collect())
}

fn revoke_pair(auth: &PathBuf, id: &str) -> io::Result<()> {
    let mut hashes = read_pair_hashes(auth)?;
    let mut matches = hashes
        .iter()
        .enumerate()
        .filter(|(_, hash)| pairing_id(hash) == id);
    let Some((index, _)) = matches.next() else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    if matches.next().is_some() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    hashes.remove(index);
    write_pair_hashes(auth, &hashes)
}

fn ensure_host(dir: &std::path::Path) -> io::Result<()> {
    let file = dir.join("browser-host.json");
    let user = RegKey::predef(HKEY_CURRENT_USER);
    fs::create_dir_all(dir)?;
    fs::write(&file, manifest()?.to_string())?;
    for browser in BROWSERS {
        let path = format!(r"Software\{}\NativeMessagingHosts\{}", browser, HOST);
        user.create_subkey(&path)?
            .0
            .set_value("", &file.as_os_str())?;
    }
    Ok(())
}

fn configure(dir: &std::path::Path, enabled: bool) -> io::Result<()> {
    ensure_host(dir)?;
    if !enabled {
        let auth = dir.join("browser-pair.sha256");
        if let Err(err) = fs::remove_file(auth) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(err);
            }
        }
        let records = pairing_records_path(dir);
        if let Err(err) = fs::remove_file(records) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(err);
            }
        }
    }
    Ok(())
}

fn valid_token(token: &str) -> bool {
    token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

fn token_hash(token: &str) -> Option<Vec<u8>> {
    valid_token(token).then(|| Sha256::digest(token.as_bytes()).to_vec())
}

// Recheck under the same lock as cancellation/revocation, after the window replied.
fn confirm_pair(auth: &PathBuf, pending: &mut Option<Vec<u8>>, hash: &[u8]) -> io::Result<bool> {
    let mut hashes = read_pair_hashes(auth)?;
    if hashes.contains(&hash.to_vec()) {
        return Ok(true);
    }
    if pending.as_deref() != Some(hash) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    hashes.push(hash.to_vec());
    write_pair_hashes(auth, &hashes)?;
    *pending = None;
    Ok(true)
}

#[tauri::command]
pub fn browser_pairing(
    window: WebviewWindow,
    action: String,
    token: Option<String>,
    id: Option<String>,
) -> Result<Value, ()> {
    if window.label() != "main" {
        return Err(());
    }
    let app = window.app_handle();
    let bridge = app.state::<Bridge>();
    let mut pending = bridge.pending_code.lock().map_err(|_| ())?;
    let dir = app.path().app_config_dir().map_err(|_| ())?;
    let auth = dir.join("browser-pair.sha256");
    match action.as_str() {
        "add" | "enable" => {
            let hash = token.as_deref().and_then(token_hash).ok_or(())?;
            configure(&dir, true).map_err(|_| ())?;
            *pending = Some(hash);
        }
        "cancel" => {
            if token.as_deref().and_then(token_hash) == *pending {
                *pending = None;
            }
        }
        "revoke" => {
            let id = id.as_deref().ok_or(())?;
            revoke_pair(&auth, id).map_err(|_| ())?;
            remove_pairing_record(&dir, id).map_err(|_| ())?;
            if pending.is_none() && read_pair_hashes(&auth).map_err(|_| ())?.is_empty() {
                configure(&dir, false).map_err(|_| ())?;
            }
        }
        "disable" => {
            *pending = None;
            configure(&dir, false).map_err(|_| ())?;
        }
        "status" => ensure_host(&dir).map_err(|_| ())?,
        _ => return Err(()),
    }
    let hashes = read_pair_hashes(&auth).map_err(|_| ())?;
    let ids: Vec<_> = hashes.iter().map(|hash| pairing_id(hash)).collect();
    let records = pairing_records_for(&dir, &hashes).map_err(|_| ())?;
    Ok(json!({"ids": ids, "records": records, "pending": pending.is_some()}))
}

// Keep concurrent replies isolated even for requests to the same site.
#[derive(Default)]
struct BridgeMetrics {
    active: usize,
    total: u64,
    successful: u64,
    failed: u64,
    last_request_at: Option<u64>,
    last_error: Option<String>,
}

#[derive(Default)]
pub struct Bridge {
    pending_code: Mutex<Option<Vec<u8>>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    serial: AtomicU64,
    metrics: Mutex<BridgeMetrics>,
}

struct RequestMetricGuard<'a> {
    metrics: &'a Mutex<BridgeMetrics>,
    success: bool,
    error: Option<String>,
}

impl<'a> RequestMetricGuard<'a> {
    fn new(metrics: &'a Mutex<BridgeMetrics>) -> Self {
        if let Ok(mut value) = metrics.lock() {
            value.active += 1;
            value.total += 1;
            value.last_request_at = Some(now_seconds());
        }
        Self {
            metrics,
            success: false,
            error: None,
        }
    }

    fn finish(&mut self, reply: &Value) {
        self.success = reply.get("error").is_none();
        self.error = reply
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned);
    }
}

impl Drop for RequestMetricGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut value) = self.metrics.lock() {
            value.active = value.active.saturating_sub(1);
            if self.success {
                value.successful += 1;
                value.last_error = None;
            } else {
                value.failed += 1;
                value.last_error = Some(self.error.clone().unwrap_or_else(|| "failed".to_owned()));
            }
        }
    }
}

#[tauri::command]
pub fn browser_diagnostics(
    window: WebviewWindow,
    state: tauri::State<Bridge>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("invalid window".to_owned());
    }
    let app = window.app_handle();
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|error| error.to_string())?;
    let host_file = dir.join("browser-host.json");
    let host_registered = ensure_host(&dir).is_ok() && host_file.is_file();
    let pairings =
        read_pair_hashes(&dir.join("browser-pair.sha256")).map_err(|error| error.to_string())?;
    let metrics = state
        .metrics
        .lock()
        .map_err(|_| "metrics unavailable".to_owned())?;
    Ok(json!({
        "hostRegistered": host_registered,
        "pairingCount": pairings.len(),
        "activeRequests": metrics.active,
        "totalRequests": metrics.total,
        "successfulRequests": metrics.successful,
        "failedRequests": metrics.failed,
        "lastRequestAt": metrics.last_request_at,
        "lastError": metrics.last_error,
    }))
}

#[tauri::command]
pub fn browser_reply(window: WebviewWindow, state: tauri::State<Bridge>, id: u64, response: Value) {
    if window.label() != "main" {
        return;
    }
    let mut pending = state.pending.lock().unwrap();
    if let Some(tx) = pending.remove(&id) {
        let _ = tx.send(response);
    }
}

fn authenticate(
    mut request: Value,
    hashes: &[Vec<u8>],
    pending: Option<&[u8]>,
) -> Option<(Value, Vec<u8>)> {
    let token = request.as_object_mut()?.remove("token")?;
    let hash = token_hash(token.as_str()?)?;
    (hashes.contains(&hash) || (request["action"] == "ping" && pending == Some(hash.as_slice())))
        .then_some((request, hash))
}

async fn ask_window(app: &AppHandle, request: Value) -> Value {
    let state = app.state::<Bridge>();
    let mut metric = RequestMetricGuard::new(&state.metrics);
    let (request, authorized) = if request["action"] == "probe" {
        (json!({"action":"probe"}), None)
    } else {
        let Ok(dir) = app.path().app_config_dir() else {
            return json!({"error":"failed"});
        };
        let auth = dir.join("browser-pair.sha256");
        let Ok(hashes) = read_pair_hashes(&auth) else {
            return json!({"error":"failed"});
        };
        let pending = state.pending_code.lock().unwrap();
        let Some((request, hash)) = authenticate(request, &hashes, pending.as_deref()) else {
            return json!({"error":"unpaired"});
        };
        (request, Some((dir, auth, hash)))
    };
    let ping = request["action"] == "ping";
    let list = request["action"] == "list";
    let id = state.serial.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    state.pending.lock().unwrap().insert(id, tx);
    crate::background::wake_main(app);
    let sent = app.emit_to(
        "main",
        "fallvault:browser",
        json!({"id":id, "request": request, "pairing": authorized.as_ref().map(|(_, _, hash)| pairing_id(hash))}),
    );
    let reply = if sent.is_ok() {
        timeout(Duration::from_secs(5), rx)
            .await
            .ok()
            .and_then(Result::ok)
    } else {
        None
    };
    state.pending.lock().unwrap().remove(&id);
    crate::background::schedule_background(app);
    let mut reply = reply.unwrap_or_else(|| json!({"error":"timeout"}));
    if let Some((dir, auth, hash)) = authorized {
        if ping && reply["connected"] == true {
            let result = confirm_pair(&auth, &mut state.pending_code.lock().unwrap(), &hash);
            match result {
                Ok(true) => {
                    if update_pairing_record(&dir, &hash, request.get("client")).is_err() {
                        return json!({"error":"failed"});
                    }
                    let _ = app.emit_to("main", "fallvault:pairings-changed", ());
                }
                Ok(false) => (),
                Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                    return json!({"error":"unpaired"})
                }
                Err(_) => return json!({"error":"failed"}),
            }
            reply["pairingId"] = json!(pairing_id(&hash));
        } else if !ping && !read_pair_hashes(&auth).is_ok_and(|hashes| hashes.contains(&hash)) {
            return json!({"error":"unpaired"});
        } else if list && (reply["accounts"].is_array() || reply["error"] == "locked") {
            reply["pairingId"] = json!(pairing_id(&hash));
        }
        if !ping && reply.get("error").is_none() {
            let _ = update_pairing_record(&dir, &hash, request.get("client"));
        }
    }
    metric.finish(&reply);
    reply
}

async fn serve(app: &AppHandle, pipe: &mut NamedPipeServer) -> io::Result<()> {
    if !same_executable(pipe, false) {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let len = pipe.read_u32_le().await? as usize;
    if !(1..=REQUEST_LIMIT).contains(&len) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut request = vec![0; len];
    pipe.read_exact(&mut request).await?;
    let reply = ask_window(app, serde_json::from_slice(&request)?).await;
    let mut data = serde_json::to_vec(&reply)?;
    if data.len() > RESPONSE_LIMIT {
        data = br#"{"error":"large"}"#.to_vec();
    }
    pipe.write_u32_le(data.len() as u32).await?;
    pipe.write_all(&data).await?;
    pipe.read_u8().await?;
    Ok(())
}

fn listener(first: bool) -> io::Result<NamedPipeServer> {
    ServerOptions::new()
        .first_pipe_instance(first)
        .reject_remote_clients(true)
        .create(pipe_name())
}

// Reusing a disconnected instance can surface the previous client's buffered EOF.
// Keep the next listener ready before processing the connected instance.
async fn accept(next: &mut NamedPipeServer) -> io::Result<NamedPipeServer> {
    next.connect().await?;
    Ok(std::mem::replace(next, listener(false)?))
}

pub fn start(app: AppHandle) {
    app.manage(Bridge::default());
    tauri::async_runtime::spawn(async move {
        let Ok(mut next) = listener(true) else {
            return;
        };
        while let Ok(mut pipe) = accept(&mut next).await {
            let request_app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = timeout(Duration::from_secs(8), serve(&request_app, &mut pipe)).await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_frames_and_pairing_fail_closed() {
        assert_eq!(read_request(&b"\x02\0\0\0{}"[..]).unwrap(), b"{}");
        for bytes in [&b"\0\0\0\0"[..], &b"\x01\x10\0\0"[..], &b"\x02\0\0\0{"[..]] {
            assert!(read_request(bytes).is_err());
        }
        let token = "0123456789abcdef0123456789abcdef";
        let request = json!({"token":token,"action":"list"});
        let hash = Sha256::digest(token.as_bytes()).to_vec();
        assert!(authenticate(request.clone(), &[], None).is_none());
        assert!(authenticate(request.clone(), &[vec![0; 32]], None).is_none());
        assert_eq!(
            authenticate(request, &[hash], None).map(|(request, _)| request),
            Some(json!({"action":"list"}))
        );
        assert_eq!(manifest().unwrap()["allowed_origins"], json!([EXTENSION]));
        assert!(BROWSERS.contains(&r"Google\Chrome"));
        assert!(BROWSERS.contains(&r"Microsoft\Edge"));
        assert!(BROWSERS.contains(&r"Chromium"));
    }

    #[test]
    fn pending_codes_only_allow_ping_and_do_not_create_records() {
        let file =
            std::env::temp_dir().join(format!("fallvault-unused-{}.sha256", std::process::id()));
        assert!(!file.exists());
        let code = "e".repeat(32);
        let hash = token_hash(&code).unwrap();
        let mut pending = Some(hash.clone());
        for action in ["fill", "list", "invalid"] {
            assert!(authenticate(
                json!({"action":action,"token":code}),
                &[],
                pending.as_deref()
            )
            .is_none());
        }
        let ping = json!({"action":"ping","token":code});
        assert!(authenticate(ping.clone(), &[], pending.as_deref()).is_some());
        assert!(authenticate(
            json!({"action":"ping","token":"a".repeat(32)}),
            &[],
            pending.as_deref()
        )
        .is_none());
        assert!(read_pair_hashes(&file).unwrap().is_empty());
        // Replacement or closing the dialog while a reply is in flight cancels it.
        pending = token_hash(&"f".repeat(32));
        assert!(authenticate(ping, &[], pending.as_deref()).is_none());
        assert!(confirm_pair(&file, &mut pending, &hash).is_err());
        assert!(confirm_pair(&file, &mut None, &hash).is_err());
        assert!(!file.exists());
    }

    #[test]
    fn adding_and_revoking_one_pair_preserves_other_browsers() {
        let file =
            std::env::temp_dir().join(format!("fallvault-pair-test-{}.sha256", std::process::id()));
        let first = "a".repeat(32);
        let second = "b".repeat(32);
        let original = Sha256::digest(first.as_bytes()).to_vec();
        fs::File::create_new(&file)
            .unwrap()
            .write_all(&original)
            .unwrap();
        let accepted = |token: &str| {
            authenticate(
                json!({"action":"fill","token":token}),
                &read_pair_hashes(&file).unwrap(),
                None,
            )
            .is_some()
        };
        assert!(accepted(&first));
        let hash = token_hash(&second).unwrap();
        let mut pending = Some(hash.clone());
        assert!(!accepted(&second));
        assert_eq!(read_pair_hashes(&file).unwrap().len(), 1);
        assert!(confirm_pair(&file, &mut pending, &hash).unwrap());
        assert!(pending.is_none());
        assert!(confirm_pair(&file, &mut pending, &hash).unwrap());
        assert_eq!(read_pair_hashes(&file).unwrap().len(), 2);
        assert!(accepted(&first) && accepted(&second));
        assert!(revoke_pair(&file, "missing").is_err());
        revoke_pair(&file, &pairing_id(&original)).unwrap();
        assert!(confirm_pair(&file, &mut pending, &original).is_err());
        assert!(!accepted(&first) && accepted(&second));
        fs::remove_file(&file).unwrap();
        assert!(!accepted(&first) && !accepted(&second));
    }

    #[test]
    fn pairing_records_show_browser_and_last_connection() {
        let dir = std::env::temp_dir().join(format!("fallvault-record-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let hash = token_hash(&"c".repeat(32)).unwrap();
        update_pairing_record(&dir, &hash, Some(&json!({"browser":"Edge"}))).unwrap();
        let records = pairing_records_for(&dir, &[hash]).unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["browser"], "Edge");
        assert_eq!(records[0]["status"], "connected");
        assert!(records[0]["lastSeenAt"].as_u64().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pending_replies_are_isolated_by_request_id() {
        let bridge = Bridge::default();
        let (first_tx, first_rx) = oneshot::channel();
        let (second_tx, second_rx) = oneshot::channel();
        bridge.pending.lock().unwrap().insert(11, first_tx);
        bridge.pending.lock().unwrap().insert(12, second_tx);

        assert!(bridge
            .pending
            .lock()
            .unwrap()
            .remove(&12)
            .unwrap()
            .send(json!("second"))
            .is_ok());
        assert!(bridge
            .pending
            .lock()
            .unwrap()
            .remove(&11)
            .unwrap()
            .send(json!("first"))
            .is_ok());
        assert_eq!(first_rx.blocking_recv().unwrap(), json!("first"));
        assert_eq!(second_rx.blocking_recv().unwrap(), json!("second"));
        assert!(bridge.pending.lock().unwrap().is_empty());
    }

    #[test]
    fn windows_pipe_handles_repeated_browser_requests() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let mut next = listener(true).unwrap();
            for _ in 0..50 {
                let host = tokio::spawn(forward(b"{}".to_vec()));
                let mut pipe = timeout(Duration::from_secs(3), accept(&mut next))
                    .await
                    .unwrap()
                    .unwrap();
                assert!(same_executable(&pipe, false));
                assert_eq!(pipe.read_u32_le().await.unwrap(), 2);
                let mut msg = [0; 2];
                pipe.read_exact(&mut msg).await.unwrap();
                assert_eq!(&msg, b"{}");
                pipe.write_u32_le(2).await.unwrap();
                pipe.write_all(b"[]").await.unwrap();
                assert_eq!(pipe.read_u8().await.unwrap(), 1);
                drop(pipe);
                assert_eq!(host.await.unwrap().unwrap(), b"[]");
            }
        });
    }
}
