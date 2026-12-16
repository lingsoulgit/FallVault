use crate::autofill::AutofillState;
use serde::Serialize;
use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::{
    thread,
    time::{Duration, Instant},
};
use tauri::{ipc::Response, AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

#[cfg(target_os = "windows")]
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, SRCCOPY,
};

const CAPTURE_RESULT_EVENT: &str = "fallvault:screen-capture-result";

#[cfg(target_os = "windows")]
struct FadeOpacity {
    hwnd: isize,
    was_layered: bool,
    attributes: Option<(u32, u8, u32)>,
}

#[cfg(target_os = "windows")]
impl FadeOpacity {
    fn new(hwnd: isize) -> Result<Self, String> {
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let was_layered = style & WS_EX_LAYERED as isize != 0;
            let (mut color, mut alpha, mut flags) = (0, 255, 0);
            let attributes = if was_layered
                && GetLayeredWindowAttributes(hwnd, &mut color, &mut alpha, &mut flags) != 0
            {
                Some((color, alpha, flags))
            } else {
                // The opaque main window can have WS_EX_LAYERED without initialized attributes.
                // Initialize them rather than making every subsequent capture fail on the read.
                windows_sys::Win32::Foundation::SetLastError(0);
                if SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED as isize) == 0
                    && windows_sys::Win32::Foundation::GetLastError() != 0
                {
                    return Err(format!(
                        "无法初始化窗口淡出：{}",
                        std::io::Error::last_os_error()
                    ));
                }
                None
            };
            Ok(Self {
                hwnd,
                was_layered,
                attributes,
            })
        }
    }

    fn set_alpha(&self, alpha: u8) -> Result<(), String> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetLayeredWindowAttributes, LWA_ALPHA};
        let (color, initial_alpha, flags) = self.attributes.unwrap_or((0, 255, 0));
        unsafe {
            if SetLayeredWindowAttributes(
                self.hwnd,
                color,
                ((alpha as u16 * initial_alpha as u16) / 255) as u8,
                flags | LWA_ALPHA,
            ) == 0
            {
                return Err(format!(
                    "无法设置窗口透明度：{}",
                    std::io::Error::last_os_error()
                ));
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
impl Drop for FadeOpacity {
    fn drop(&mut self) {
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        unsafe {
            let style = GetWindowLongPtrW(self.hwnd, GWL_EXSTYLE);
            // Restore while hidden, including error paths, so the main window can show normally.
            if self.was_layered {
                SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED as isize);
                let (color, alpha, flags) = self.attributes.unwrap_or((0, 255, LWA_ALPHA));
                SetLayeredWindowAttributes(self.hwnd, color, alpha, flags);
            } else {
                SetLayeredWindowAttributes(self.hwnd, 0, 255, LWA_ALPHA);
                SetWindowLongPtrW(self.hwnd, GWL_EXSTYLE, style & !(WS_EX_LAYERED as isize));
            }
        }
    }
}

fn fade_alpha(step: u32) -> u8 {
    let remaining = 1.0 - step.min(10) as f64 / 10.0;
    (255.0 * remaining * remaining).round() as u8
}

#[cfg(target_os = "windows")]
fn fade_main_before_capture(app: &AppHandle, session_id: &str) -> Result<(), String> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let fade_app = app.clone();
    let session_id = session_id.to_string();
    // Change compositor opacity without AnimateWindow's legacy window snapshot.
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            let is_active = || {
                fade_app
                    .state::<Arc<ScreenCaptureState>>()
                    .info
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|info| info.session_id == session_id)
            };
            if !is_active() {
                return Err("截图会话已结束".into());
            }
            let window = fade_app.get_webview_window("main").ok_or("找不到主窗口")?;
            let hwnd = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
            let opacity = FadeOpacity::new(hwnd)?;
            for step in 0..=10 {
                if !is_active() {
                    drop(opacity);
                    restore_main_window(&fade_app);
                    return Err("截图会话已结束".into());
                }
                opacity.set_alpha(fade_alpha(step))?;
                if step < 10 {
                    thread::sleep(Duration::from_millis(16));
                }
            }
            window.hide().map_err(|error| error.to_string())?;
            drop(opacity);
            if !is_active() {
                restore_main_window(&fade_app);
                return Err("截图会话已结束".into());
            }
            Ok(())
        })();
        let _ = sender.send(result);
    })
    .map_err(|error| error.to_string())?;
    receiver
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| "主窗口淡出超时".to_string())??;
    unsafe {
        if windows_sys::Win32::Graphics::Dwm::DwmFlush() < 0 {
            return Err("无法同步桌面画面".into());
        }
    }
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCaptureInfo {
    session_id: String,
    owner_id: String,
    ready: bool,
    #[serde(skip)]
    awaiting_response_since: Option<Instant>,
    stage: &'static str,
    pub is_en: bool,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Default)]
pub struct ScreenCaptureState {
    transitions: Mutex<()>,
    info: Mutex<Option<ScreenCaptureInfo>>,
    prepared: Mutex<Option<(String, bool)>>,
    preparing: Mutex<HashSet<String>>,
    released_owners: Mutex<VecDeque<String>>,
}

impl ScreenCaptureState {
    pub fn is_active(&self) -> bool {
        self.info.lock().unwrap().is_some()
    }
}

#[derive(Debug, PartialEq)]
enum PreparationClaim {
    Reuse,
    SkipIdle,
    Create(Option<String>),
}

fn claim_preparation(
    state: &ScreenCaptureState,
    owner_id: &str,
) -> Result<PreparationClaim, String> {
    let mut released = state.released_owners.lock().unwrap();
    if released.iter().any(|id| id == owner_id) {
        return Err("截图表单已关闭".into());
    }
    let session = state.info.lock().unwrap();
    if session
        .as_ref()
        .is_some_and(|info| info.owner_id != owner_id)
    {
        return Err("截图准备请求已过期".into());
    }
    let mut prepared = state.prepared.lock().unwrap();
    if prepared.as_ref().is_some_and(|(id, _)| id == owner_id) {
        return Ok(PreparationClaim::Reuse);
    }
    let mut preparing = state.preparing.lock().unwrap();
    if preparing.contains(owner_id) {
        return Err("旧截图窗口仍在创建或清理".into());
    }
    // Focus/blur IPC can arrive out of order. Only a user-initiated capture may
    // replace a different owner. An idle prewarm can be skipped until the click.
    if session.is_none() && prepared.is_some() {
        return Ok(PreparationClaim::SkipIdle);
    }
    preparing.insert(owner_id.to_string());
    // The active capture owns preparation; an orphaned warm window must not block it.
    let previous = prepared
        .replace((owner_id.to_string(), false))
        .map(|(id, _)| id);
    // Retire displaced owners before unlocking: their old builder/destroy may still be queued.
    if let Some(previous) = &previous {
        remember_released_owner(&mut released, previous);
    }
    Ok(PreparationClaim::Create(previous))
}

struct PreparationGuard<'a> {
    state: &'a ScreenCaptureState,
    owner_id: &'a str,
}

impl Drop for PreparationGuard<'_> {
    fn drop(&mut self) {
        self.state.preparing.lock().unwrap().remove(self.owner_id);
    }
}

fn begin_capture(
    state: &ScreenCaptureState,
    autofill: &AutofillState,
    info: ScreenCaptureInfo,
) -> Result<(), String> {
    let _transition = state.transitions.lock().unwrap();
    let released = state.released_owners.lock().unwrap();
    if released.iter().any(|id| id == &info.owner_id) {
        return Err("截图表单已关闭或请求已过期".into());
    }
    let mut current = state.info.lock().unwrap();
    if current.is_some() {
        return Err("已有截图正在进行或清理，请稍后重试".into());
    }
    let mut busy = autofill.busy.lock().unwrap();
    if *busy {
        return Err("自动填充正在进行，请稍后截图".into());
    }
    *busy = true;
    *current = Some(info);
    Ok(())
}

fn with_current_capture<T>(
    state: &ScreenCaptureState,
    session_id: &str,
    action: impl FnOnce(ScreenCaptureInfo) -> Result<T, String>,
) -> Result<T, String> {
    let _transition = state.transitions.lock().unwrap();
    let info = state
        .info
        .lock()
        .unwrap()
        .clone()
        .filter(|info| info.session_id == session_id)
        .ok_or("截图会话已结束")?;
    action(info)
}

fn capture_expired(info: &ScreenCaptureInfo, elapsed: Duration) -> bool {
    (!info.ready && elapsed >= Duration::from_secs(12)) || elapsed >= Duration::from_secs(180)
}

// Only a start event that has not been acknowledged may be replayed on a fresh page.
fn overlay_unresponsive(info: &ScreenCaptureInfo) -> bool {
    !info.ready
        && info
            .awaiting_response_since
            .is_some_and(|sent| sent.elapsed() >= Duration::from_secs(2))
}

fn remember_released_owner(released: &mut VecDeque<String>, owner_id: &str) {
    if !released.iter().any(|id| id == owner_id) {
        released.push_back(owner_id.to_string());
    }
    // Bound close tokens while rejecting delayed preparation from recently closed forms.
    while released.len() > 128 {
        released.pop_front();
    }
}

fn retire_owner(state: &ScreenCaptureState, owner_id: &str) {
    remember_released_owner(&mut state.released_owners.lock().unwrap(), owner_id);
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenCaptureResult {
    session_id: String,
    outcome: String,
    value: Option<String>,
}

fn capture_label(owner_id: &str) -> String {
    format!("screen-capture-{owner_id}")
}

// The native window stays hidden; only its renderer is resumed so startup/IPC can run.
async fn wake_capture_renderer(window: &tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::core::Interface;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        window
            .with_webview(move |view| unsafe {
                let result = (|| -> windows::core::Result<()> {
                    let controller = view.controller();
                    let core = controller.CoreWebView2()?;
                    core.cast::<ICoreWebView2_3>()?.Resume()?;
                    if let Ok(memory) = core.cast::<ICoreWebView2_19>() {
                        memory.SetMemoryUsageTargetLevel(
                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                        )?;
                    }
                    controller.SetIsVisible(true)
                })();
                let _ = sender.send(result.map_err(|error| error.to_string()));
            })
            .map_err(|error| error.to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            receiver
                .recv_timeout(Duration::from_secs(3))
                .map_err(|_| "唤醒截图渲染器超时".to_string())?
        })
        .await
        .map_err(|error| error.to_string())??;
    }
    #[cfg(not(target_os = "windows"))]
    let _ = window;
    Ok(())
}

// Taking the session first makes late callbacks and repeated cleanup harmless.
#[cfg(test)]
fn take_session(state: &ScreenCaptureState, session_id: &str) -> Option<ScreenCaptureInfo> {
    take_session_if(state, session_id, |_| true)
}

fn take_session_if(
    state: &ScreenCaptureState,
    session_id: &str,
    condition: impl FnOnce(&ScreenCaptureInfo) -> bool,
) -> Option<ScreenCaptureInfo> {
    let mut info = state.info.lock().unwrap();
    if info
        .as_ref()
        .is_some_and(|info| info.session_id == session_id && condition(info))
    {
        info.take()
    } else {
        None
    }
}

fn take_prepared(state: &ScreenCaptureState, owner_id: &str) -> Option<(String, bool)> {
    let mut prepared = state.prepared.lock().unwrap();
    if prepared.as_ref().is_some_and(|(id, _)| id == owner_id) {
        prepared.take()
    } else {
        None
    }
}

fn retire_preparation(state: &ScreenCaptureState, owner_id: &str) {
    // Never allow this label to be reclaimed between clearing metadata and native destruction.
    retire_owner(state, owner_id);
    take_prepared(state, owner_id);
}

fn end_capture(
    app: &AppHandle,
    session_id: &str,
    outcome: String,
    value: Option<String>,
) -> Result<(), String> {
    end_capture_if(app, session_id, outcome, value, |_| true)
}

fn end_capture_if(
    app: &AppHandle,
    session_id: &str,
    outcome: String,
    value: Option<String>,
    condition: impl FnOnce(&ScreenCaptureInfo) -> bool,
) -> Result<(), String> {
    let state = app.state::<Arc<ScreenCaptureState>>();
    // Keep cleanup, foreground restoration and autofill protection ahead of the next start.
    let _transition = state.transitions.lock().unwrap();
    let Some(info) = take_session_if(&state, session_id, condition) else {
        return Ok(());
    };
    let discard = matches!(outcome.as_str(), "error" | "retry");
    if discard {
        retire_preparation(&app.state::<Arc<ScreenCaptureState>>(), &info.owner_id);
    }
    let close_result = if let Some(window) = app.get_webview_window(&capture_label(&info.owner_id))
    {
        let _ = window.hide();
        if discard {
            window.destroy().map_err(|error| error.to_string())
        } else {
            window
                .emit_to(window.label(), "fallvault:screen-capture-clear", session_id)
                .map_err(|error| error.to_string())
        }
    } else {
        Ok(())
    };
    // An unacknowledged start never hid the main window. Don't steal focus on retry.
    if outcome != "retry" {
        restore_main_window(app);
    }
    *app.state::<Arc<AutofillState>>().busy.lock().unwrap() = false;
    app.emit_to(
        "main",
        CAPTURE_RESULT_EVENT,
        ScreenCaptureResult {
            session_id: session_id.to_string(),
            outcome,
            value,
        },
    )
    .map_err(|error| error.to_string())?;
    close_result
}

#[tauri::command]
pub async fn prepare_screen_capture(app: AppHandle, owner_id: String) -> Result<(), String> {
    if owner_id.is_empty()
        || owner_id.len() > 64
        || !owner_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("截图窗口标识无效".into());
    }
    let state = app.state::<Arc<ScreenCaptureState>>();
    let PreparationClaim::Create(previous) = claim_preparation(&state, &owner_id)? else {
        return Ok(());
    };
    let _preparing = PreparationGuard {
        state: &state,
        owner_id: &owner_id,
    };
    if let Some(previous) = previous {
        if let Some(window) = app.get_webview_window(&capture_label(&previous)) {
            let _ = window.hide();
            if let Err(error) = window.destroy() {
                retire_preparation(&app.state::<Arc<ScreenCaptureState>>(), &owner_id);
                return Err(format!("清理旧截图窗口：{error}"));
            }
        }
    }
    if let Some(window) = app.get_webview_window(&capture_label(&owner_id)) {
        retire_preparation(&state, &owner_id);
        let _ = window.destroy();
        return Err("发现旧截图窗口残留，请重试".into());
    }
    let build_app = app.clone();
    let build_owner = owner_id.clone();
    // Native creation may wait for the UI/WebView2; leave the IPC executor available for cleanup.
    let result = tauri::async_runtime::spawn_blocking(move || {
        WebviewWindowBuilder::new(
            &build_app,
            capture_label(&build_owner),
            WebviewUrl::App(format!("capture.html?ownerId={build_owner}").into()),
        )
        .title("FallVault Screen Capture")
        .decorations(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .build()
        .map_err(|error| error.to_string())
    })
    .await
    .unwrap_or_else(|error| Err(error.to_string()));
    match result {
        Ok(window) => {
            if !state
                .prepared
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|(id, _)| id == &owner_id)
            {
                let _ = window.destroy();
                return Err("截图准备请求已过期".into());
            }
            if let Err(error) = wake_capture_renderer(&window).await {
                retire_preparation(&state, &owner_id);
                let _ = window.destroy();
                return Err(format!("唤醒截图页面：{error}"));
            }
            Ok(())
        }
        Err(error) => {
            retire_preparation(&state, &owner_id);
            Err(error.to_string())
        }
    }
}

#[tauri::command]
pub fn screen_capture_loaded(app: AppHandle, owner_id: String) -> Result<(), String> {
    let state = app.state::<Arc<ScreenCaptureState>>();
    let mut prepared = state.prepared.lock().unwrap();
    let (_, loaded) = prepared
        .as_mut()
        .filter(|(id, _)| id == &owner_id)
        .ok_or("截图窗口已释放")?;
    *loaded = true;
    Ok(())
}

#[tauri::command]
pub async fn release_screen_capture(app: AppHandle, owner_id: String) -> Result<(), String> {
    retire_owner(&app.state::<Arc<ScreenCaptureState>>(), &owner_id);
    let session = app
        .state::<Arc<ScreenCaptureState>>()
        .info
        .lock()
        .unwrap()
        .as_ref()
        .filter(|info| info.owner_id == owner_id)
        .map(|info| info.session_id.clone());
    if let Some(session) = session {
        let _ = end_capture(&app, &session, "cancelled".into(), None);
    }
    take_prepared(&app.state::<Arc<ScreenCaptureState>>(), &owner_id);
    // Failed preparation can clear metadata before the native window is actually destroyed.
    if let Some(window) = app.get_webview_window(&capture_label(&owner_id)) {
        window.destroy().map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn restore_main_window(app: &AppHandle) {
    if app.state::<Arc<ScreenCaptureState>>().is_active() {
        return;
    }
    crate::background::wake_main(app);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "windows")]
fn capture_monitor_bmp(x: i32, y: i32, width: u32, height: u32) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("屏幕尺寸无效".to_string());
    }

    let header = bmp_header(width, height)?;
    let byte_len = u32::from_le_bytes(header[2..6].try_into().unwrap()) as usize;

    unsafe {
        let screen_dc = GetDC(0);
        if screen_dc == 0 {
            return Err("无法读取屏幕画面".to_string());
        }

        let memory_dc = CreateCompatibleDC(screen_dc);
        if memory_dc == 0 {
            ReleaseDC(0, screen_dc);
            return Err("无法创建内存截图".to_string());
        }

        let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        if bitmap == 0 {
            DeleteDC(memory_dc);
            ReleaseDC(0, screen_dc);
            return Err("无法创建截图位图".to_string());
        }

        let previous = SelectObject(memory_dc, bitmap);
        let copied = BitBlt(
            memory_dc,
            0,
            0,
            width as i32,
            height as i32,
            screen_dc,
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        );
        SelectObject(memory_dc, previous);

        if copied == 0 {
            DeleteObject(bitmap);
            DeleteDC(memory_dc);
            ReleaseDC(0, screen_dc);
            return Err("无法复制屏幕画面".to_string());
        }

        let mut bitmap_info: BITMAPINFO = std::mem::zeroed();
        bitmap_info.bmiHeader.biSize = std::mem::size_of_val(&bitmap_info.bmiHeader) as u32;
        bitmap_info.bmiHeader.biWidth = width as i32;
        // 负高度要求 GDI 返回从上到下排列的像素，便于前端直接显示。
        bitmap_info.bmiHeader.biHeight = -(height as i32);
        bitmap_info.bmiHeader.biPlanes = 1;
        bitmap_info.bmiHeader.biBitCount = 32;
        bitmap_info.bmiHeader.biCompression = BI_RGB;

        let mut bmp = vec![0u8; byte_len];
        bmp[..54].copy_from_slice(&header);
        let scan_lines = GetDIBits(
            memory_dc,
            bitmap,
            0,
            height,
            bmp.as_mut_ptr().add(54).cast(),
            &mut bitmap_info,
            DIB_RGB_COLORS,
        );

        DeleteObject(bitmap);
        DeleteDC(memory_dc);
        ReleaseDC(0, screen_dc);

        if scan_lines != height as i32 {
            bmp.fill(0);
            return Err("无法读取截图像素".to_string());
        }

        // BI_RGB BMP accepts GDI's BGRX directly; let the browser decode it natively.
        Ok(bmp)
    }
}

fn bmp_header(width: u32, height: u32) -> Result<[u8; 54], String> {
    if width == 0 || height == 0 || width > i32::MAX as u32 || height > i32::MAX as u32 {
        return Err("屏幕尺寸无效".into());
    }
    let pixels = width
        .checked_mul(height)
        .and_then(|n| n.checked_mul(4))
        .ok_or("屏幕截图尺寸过大")?;
    let total = pixels.checked_add(54).ok_or("屏幕截图尺寸过大")?;
    let mut header = [0u8; 54];
    header[..2].copy_from_slice(b"BM");
    header[2..6].copy_from_slice(&total.to_le_bytes());
    header[10..14].copy_from_slice(&54u32.to_le_bytes());
    header[14..18].copy_from_slice(&40u32.to_le_bytes());
    header[18..22].copy_from_slice(&(width as i32).to_le_bytes());
    header[22..26].copy_from_slice(&(-(height as i32)).to_le_bytes());
    header[26..28].copy_from_slice(&1u16.to_le_bytes());
    header[28..30].copy_from_slice(&32u16.to_le_bytes());
    header[34..38].copy_from_slice(&pixels.to_le_bytes());
    Ok(header)
}

#[tauri::command]
pub async fn open_screen_capture(
    app: AppHandle,
    autofill_state: State<'_, Arc<AutofillState>>,
    capture_state: State<'_, Arc<ScreenCaptureState>>,
    is_en: bool,
    session_id: String,
    owner_id: String,
) -> Result<(), String> {
    if session_id.is_empty()
        || session_id.len() > 64
        || !session_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("截图会话无效".into());
    }
    let main_window = app
        .get_webview_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;

    let monitor = main_window
        .current_monitor()
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "找不到当前显示器".to_string())?;
    let position = *monitor.position();
    let size = *monitor.size();

    // 截图和框选期间屏蔽自动填充热键，避免用户拖动时误触发。
    begin_capture(
        &capture_state,
        &autofill_state,
        ScreenCaptureInfo {
            session_id: session_id.clone(),
            owner_id: owner_id.clone(),
            ready: false,
            awaiting_response_since: None,
            stage: "加载截图页面",
            is_en,
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        },
    )?;

    let watchdog_app = app.clone();
    let watchdog_id = session_id.clone();
    let started = Instant::now();
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(100));
        let (unresponsive, stage) = {
            let state = watchdog_app.state::<Arc<ScreenCaptureState>>();
            let info = state.info.lock().unwrap();
            let Some(info) = info.as_ref().filter(|info| info.session_id == watchdog_id) else {
                return;
            };
            let unresponsive = overlay_unresponsive(info);
            if !unresponsive && !capture_expired(info, started.elapsed()) {
                continue;
            }
            (unresponsive, info.stage)
        };
        // Recheck under the session lock: the page may have answered since the first check.
        let _ = end_capture_if(
            &watchdog_app,
            &watchdog_id,
            if unresponsive { "retry" } else { "error" }.into(),
            Some(format!("截图超时：{stage}，已清理截图窗口")),
            |info| {
                if unresponsive {
                    overlay_unresponsive(info)
                } else {
                    capture_expired(info, started.elapsed())
                }
            },
        );
    });

    let result = async {
        prepare_screen_capture(app.clone(), owner_id.clone())
            .await
            .map_err(|error| format!("准备截图窗口：{error}"))?;
        // Warm windows may have become inactive since loading; wake before waiting for JS.
        let wake_result = match app.get_webview_window(&capture_label(&owner_id)) {
            Some(window) => wake_capture_renderer(&window).await,
            // A concurrent prewarm may still be building it; that builder wakes it on completion.
            None => Ok(()),
        };
        wake_result.map_err(|error| format!("唤醒截图页面：{error}"))?;
        let wait_app = app.clone();
        let wait_owner = owner_id.clone();
        let loaded = tauri::async_runtime::spawn_blocking(move || {
            for _ in 0..1200 {
                let state = wait_app.state::<Arc<ScreenCaptureState>>();
                match state.prepared.lock().unwrap().as_ref() {
                    Some((id, true)) if id == &wait_owner => {
                        // The page can announce readiness before its builder has finished waking it.
                        if !state.preparing.lock().unwrap().contains(id) {
                            return true;
                        }
                    }
                    Some((id, _)) if id == &wait_owner => {}
                    _ => return false,
                }
                thread::sleep(Duration::from_millis(10));
            }
            false
        })
        .await
        .map_err(|error| error.to_string())?;
        if !loaded {
            return Err("截图页面未能完成加载".to_string());
        }
        with_current_capture(&capture_state, &session_id, |_| {
            let capture_window = app
                .get_webview_window(&capture_label(&owner_id))
                .ok_or("找不到截图窗口")?;

            if let Err(error) = capture_window.set_position(position) {
                return Err(format!("定位截图窗口：{error}"));
            }
            if let Err(error) = capture_window.set_size(size) {
                return Err(format!("调整截图窗口：{error}"));
            }
            {
                let mut info = capture_state.info.lock().unwrap();
                let info = info
                    .as_mut()
                    .filter(|info| info.session_id == session_id)
                    .ok_or("截图准备超时")?;
                info.stage = "等待截图页面响应";
                info.awaiting_response_since = Some(Instant::now());
            }

            capture_window
                .emit_to(
                    capture_window.label(),
                    "fallvault:screen-capture-start",
                    &session_id,
                )
                .map_err(|error| error.to_string())?;

            Ok(())
        })
    }
    .await;
    if let Err(error) = &result {
        let _ = end_capture(&app, &session_id, "error".into(), Some(error.clone()));
    }
    result
}

#[tauri::command]
pub fn get_screen_capture_info(
    capture_state: State<'_, Arc<ScreenCaptureState>>,
    session_id: String,
) -> Result<ScreenCaptureInfo, String> {
    let mut info = capture_state.info.lock().unwrap();
    let info = info
        .as_mut()
        .filter(|info| info.session_id == session_id)
        .ok_or("找不到截图会话")?;
    info.awaiting_response_since = None;
    info.stage = "等待抓取屏幕";
    Ok(info.clone())
}

#[tauri::command]
pub async fn capture_screen_region(
    app: AppHandle,
    capture_state: State<'_, Arc<ScreenCaptureState>>,
    session_id: String,
) -> Result<Response, String> {
    let info = {
        let mut info = capture_state.info.lock().unwrap();
        let info = info
            .as_mut()
            .filter(|info| info.session_id == session_id)
            .ok_or("找不到截图会话")?;
        info.stage = "淡出并抓取屏幕";
        info.clone()
    };
    let (x, y, width, height) = (info.x, info.y, info.width, info.height);
    if width == 0 || height == 0 {
        return Err("屏幕尺寸无效".to_string());
    }

    #[cfg(target_os = "windows")]
    let fade_session_id = session_id.clone();
    #[cfg(target_os = "windows")]
    let capture_result = match tauri::async_runtime::spawn_blocking(move || {
        fade_main_before_capture(&app, &fade_session_id)?;
        capture_monitor_bmp(x, y, width, height)
    })
    .await
    {
        Ok(result) => result,
        Err(error) => Err(error.to_string()),
    };

    #[cfg(not(target_os = "windows"))]
    let capture_result: Result<Vec<u8>, String> = Err("区域截图目前仅支持 Windows".to_string());

    let mut bmp = capture_result?;
    {
        let mut info = capture_state.info.lock().unwrap();
        let Some(info) = info.as_mut().filter(|info| info.session_id == session_id) else {
            bmp.fill(0);
            return Err("截图会话已结束".into());
        };
        info.stage = "解码并绘制截图";
    }

    // Send an in-memory BMP, avoiding the debug build's full-screen pixel conversion loop.
    // 全程只在内存中传递，不调用系统截图工具，也不写入剪贴板或磁盘。
    Ok(Response::new(bmp))
}

#[tauri::command]
pub async fn show_screen_capture(app: AppHandle, session_id: String) -> Result<(), String> {
    let state = app.state::<Arc<ScreenCaptureState>>();
    with_current_capture(&state, &session_id, |info| {
        if info.ready {
            return Ok(());
        }
        let window = app
            .get_webview_window(&capture_label(&info.owner_id))
            .ok_or_else(|| "找不到截图窗口".to_string())?;

        window.show().map_err(|error| error.to_string())?;
        let _ = window.set_focus();
        if let Some(info) = app
            .state::<Arc<ScreenCaptureState>>()
            .info
            .lock()
            .unwrap()
            .as_mut()
            .filter(|info| info.session_id == session_id)
        {
            info.ready = true;
            info.stage = "框选二维码";
        }
        app.emit_to(
            "main",
            CAPTURE_RESULT_EVENT,
            ScreenCaptureResult {
                session_id: session_id.clone(),
                outcome: "ready".into(),
                value: None,
            },
        )
        .map_err(|error| error.to_string())?;
        Ok(())
    })
}

#[tauri::command]
pub async fn finish_screen_capture(
    app: AppHandle,
    session_id: String,
    outcome: String,
    value: Option<String>,
) -> Result<(), String> {
    end_capture(&app, &session_id, outcome, value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(session_id: &str, owner_id: &str) -> ScreenCaptureInfo {
        ScreenCaptureInfo {
            session_id: session_id.into(),
            owner_id: owner_id.into(),
            ready: false,
            awaiting_response_since: None,
            stage: "加载截图页面",
            is_en: false,
            x: 0,
            y: 0,
            width: 100,
            height: 100,
        }
    }

    #[test]
    fn delayed_open_from_retired_form_cannot_cancel_or_unlock_a_new_capture() {
        let state = ScreenCaptureState::default();
        let autofill = AutofillState::new();
        retire_owner(&state, "closed-form");
        assert!(begin_capture(&state, &autofill, session("late", "closed-form")).is_err());
        assert!(!*autofill.busy.lock().unwrap());
        begin_capture(&state, &autofill, session("current", "live-form")).unwrap();
        assert!(begin_capture(&state, &autofill, session("late", "closed-form")).is_err());
        assert!(begin_capture(&state, &autofill, session("parallel", "live-form")).is_err());
        assert_eq!(
            state.info.lock().unwrap().as_ref().unwrap().session_id,
            "current"
        );
        assert!(*autofill.busy.lock().unwrap());
    }

    #[test]
    fn concurrent_opens_admit_only_one_session() {
        let state = Arc::new(ScreenCaptureState::default());
        let autofill = Arc::new(AutofillState::new());
        let barrier = Arc::new(std::sync::Barrier::new(8));
        let handles: Vec<_> = (0..8)
            .map(|index| {
                let (state, autofill, barrier) = (state.clone(), autofill.clone(), barrier.clone());
                thread::spawn(move || {
                    barrier.wait();
                    begin_capture(&state, &autofill, session(&index.to_string(), "form")).is_ok()
                })
            })
            .collect();
        assert_eq!(
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .filter(|success| *success)
                .count(),
            1
        );
        assert!(*autofill.busy.lock().unwrap());
    }

    #[test]
    fn capture_cannot_take_over_autofill_busy_protection() {
        let state = ScreenCaptureState::default();
        let autofill = AutofillState::new();
        *autofill.busy.lock().unwrap() = true;
        assert!(begin_capture(&state, &autofill, session("capture", "form")).is_err());
        assert!(state.info.lock().unwrap().is_none());
        assert!(*autofill.busy.lock().unwrap());
        *autofill.busy.lock().unwrap() = false;
        begin_capture(&state, &autofill, session("capture", "form")).unwrap();
        assert!(*autofill.busy.lock().unwrap());
    }

    #[test]
    fn new_start_waits_for_cleanup_to_finish_its_autofill_side_effects() {
        let state = Arc::new(ScreenCaptureState::default());
        let autofill = Arc::new(AutofillState::new());
        begin_capture(&state, &autofill, session("old", "form")).unwrap();
        let cleanup = state.transitions.lock().unwrap();
        take_session(&state, "old").unwrap();
        let (started, waiting) = std::sync::mpsc::channel();
        let (next_state, next_autofill) = (state.clone(), autofill.clone());
        let next = thread::spawn(move || {
            started.send(()).unwrap();
            begin_capture(&next_state, &next_autofill, session("new", "form")).unwrap();
        });
        waiting.recv().unwrap();
        *autofill.busy.lock().unwrap() = false;
        drop(cleanup);
        next.join().unwrap();
        assert!(*autofill.busy.lock().unwrap());
        assert_eq!(
            state.info.lock().unwrap().as_ref().unwrap().session_id,
            "new"
        );
        assert!(
            with_current_capture::<()>(&state, "old", |_| panic!("stale show/start executed"))
                .is_err()
        );
    }

    #[test]
    fn retry_only_before_the_overlay_acknowledges_start() {
        let state = ScreenCaptureState::default();
        let mut info = session("capture", "form");
        assert!(!overlay_unresponsive(&info));
        info.awaiting_response_since = Some(Instant::now());
        assert!(!overlay_unresponsive(&info));
        info.awaiting_response_since = Some(Instant::now() - Duration::from_secs(3));
        assert!(overlay_unresponsive(&info));
        *state.info.lock().unwrap() = Some(info);
        state
            .info
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .awaiting_response_since = None;
        assert!(take_session_if(&state, "capture", overlay_unresponsive).is_none());
        assert!(state.is_active());
    }

    #[test]
    fn delayed_preparation_timeout_cannot_close_a_page_that_became_ready() {
        let state = ScreenCaptureState::default();
        *state.info.lock().unwrap() = Some(session("capture", "form"));
        let preparation_elapsed = Duration::from_secs(12);
        assert!(capture_expired(
            state.info.lock().unwrap().as_ref().unwrap(),
            preparation_elapsed
        ));
        state.info.lock().unwrap().as_mut().unwrap().ready = true;
        assert!(take_session_if(&state, "capture", |info| capture_expired(
            info,
            preparation_elapsed
        ))
        .is_none());
        assert!(
            take_session_if(&state, "capture", |info| capture_expired(
                info,
                Duration::from_secs(3_600)
            ))
            .unwrap()
            .ready
        );
    }

    #[test]
    fn pending_builder_remains_exclusive_after_old_retirement_tokens_are_evicted() {
        let state = ScreenCaptureState::default();
        claim_preparation(&state, "slow-builder").unwrap();
        let guard = PreparationGuard {
            state: &state,
            owner_id: "slow-builder",
        };
        for index in 0..160 {
            let owner_id = format!("foreground-{index}");
            *state.info.lock().unwrap() = Some(session("active", &owner_id));
            claim_preparation(&state, &owner_id).unwrap();
            take_session(&state, "active").unwrap();
            drop(PreparationGuard {
                state: &state,
                owner_id: &owner_id,
            });
        }
        assert!(!state
            .released_owners
            .lock()
            .unwrap()
            .iter()
            .any(|owner| owner == "slow-builder"));
        assert!(claim_preparation(&state, "slow-builder").is_err());
        assert_eq!(
            claim_preparation(&state, "foreground-159").unwrap(),
            PreparationClaim::Reuse
        );
        drop(guard);
        assert!(state.preparing.lock().unwrap().is_empty());
    }

    #[test]
    fn displaced_warm_owner_cannot_create_a_second_window_while_teardown_is_pending() {
        let state = ScreenCaptureState::default();
        assert_eq!(
            claim_preparation(&state, "first").unwrap(),
            PreparationClaim::Create(None)
        );
        assert_eq!(
            claim_preparation(&state, "late-idle").unwrap(),
            PreparationClaim::SkipIdle
        );
        assert_eq!(
            claim_preparation(&state, "first").unwrap(),
            PreparationClaim::Reuse
        );
        *state.info.lock().unwrap() = Some(session("active", "second"));
        assert_eq!(
            claim_preparation(&state, "second").unwrap(),
            PreparationClaim::Create(Some("first".into()))
        );
        take_session(&state, "active").unwrap();
        // The first native window may still exist while its queued destroy is pending.
        assert!(claim_preparation(&state, "first").is_err());
        assert_eq!(
            claim_preparation(&state, "second").unwrap(),
            PreparationClaim::Reuse
        );
        assert!(take_prepared(&state, "first").is_none());
    }

    #[test]
    fn failed_preparation_cannot_reuse_its_label_before_native_cleanup_finishes() {
        let state = ScreenCaptureState::default();
        claim_preparation(&state, "failed").unwrap();
        retire_preparation(&state, "failed");
        assert!(state.prepared.lock().unwrap().is_none());
        assert!(claim_preparation(&state, "failed").is_err());
        assert_eq!(
            claim_preparation(&state, "retry").unwrap(),
            PreparationClaim::Create(None)
        );
        retire_preparation(&state, "failed");
        assert_eq!(
            claim_preparation(&state, "retry").unwrap(),
            PreparationClaim::Reuse
        );
    }

    #[test]
    fn active_capture_replaces_orphaned_preparation_and_rejects_late_old_requests() {
        let state = ScreenCaptureState::default();
        *state.prepared.lock().unwrap() = Some(("orphan".into(), false));
        *state.info.lock().unwrap() = Some(session("current-session", "current-owner"));
        assert_eq!(
            claim_preparation(&state, "current-owner").unwrap(),
            PreparationClaim::Create(Some("orphan".into()))
        );
        assert!(claim_preparation(&state, "orphan").is_err());
        assert!(take_prepared(&state, "orphan").is_none());
        assert_eq!(
            claim_preparation(&state, "current-owner").unwrap(),
            PreparationClaim::Reuse
        );
    }

    #[test]
    fn closing_a_form_before_its_prepare_request_arrives_prevents_resurrection() {
        let state = ScreenCaptureState::default();
        retire_owner(&state, "closed-owner");
        assert!(claim_preparation(&state, "closed-owner").is_err());
        assert!(state.prepared.lock().unwrap().is_none());
        assert_eq!(
            claim_preparation(&state, "new-owner").unwrap(),
            PreparationClaim::Create(None)
        );
        retire_owner(&state, "closed-owner");
        assert!(take_prepared(&state, "closed-owner").is_none());
        assert_eq!(
            claim_preparation(&state, "new-owner").unwrap(),
            PreparationClaim::Reuse
        );
    }

    #[test]
    fn bmp_preserves_top_down_32_bit_gdi_layout() {
        let header = bmp_header(3, 2).unwrap();
        assert_eq!(&header[..2], b"BM");
        assert_eq!(u32::from_le_bytes(header[2..6].try_into().unwrap()), 78);
        assert_eq!(u32::from_le_bytes(header[10..14].try_into().unwrap()), 54);
        assert_eq!(i32::from_le_bytes(header[18..22].try_into().unwrap()), 3);
        assert_eq!(i32::from_le_bytes(header[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(header[28..30].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(header[30..34].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(header[34..38].try_into().unwrap()), 24);
        assert!(bmp_header(0, 100).is_err());
        assert!(bmp_header(100, 0).is_err());
        assert!(bmp_header(u32::MAX, 1).is_err());
        assert!(bmp_header(65536, 65536).is_err());
    }

    #[test]
    fn fade_reaches_transparent_monotonically_without_early_zero() {
        assert_eq!(fade_alpha(0), 255);
        assert_eq!(fade_alpha(10), 0);
        assert_eq!(fade_alpha(u32::MAX), 0);
        for step in 1..10 {
            assert!(fade_alpha(step) <= fade_alpha(step - 1));
            assert!(fade_alpha(step) > 0);
        }
    }

    #[test]
    fn stale_form_cleanup_cannot_release_another_forms_prepared_window() {
        let state = ScreenCaptureState::default();
        *state.prepared.lock().unwrap() = Some(("new-owner".into(), true));
        assert!(take_prepared(&state, "old-owner").is_none());
        assert_eq!(
            take_prepared(&state, "new-owner"),
            Some(("new-owner".into(), true))
        );
        assert!(take_prepared(&state, "new-owner").is_none());
    }

    #[test]
    fn stale_finish_cannot_clear_a_new_capture_and_cleanup_is_repeatable() {
        let state = ScreenCaptureState::default();
        *state.info.lock().unwrap() = Some(session("new", "owner"));
        assert!(take_session(&state, "old").is_none());
        assert!(take_session(&state, "new").is_some());
        assert!(take_session(&state, "new").is_none());
    }
}
