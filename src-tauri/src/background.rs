use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct MainBackgroundState {
    generation: AtomicU64,
    allow_suspend: AtomicBool,
    worker_running: AtomicBool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    Normal,
    LowMemory,
    Suspend,
}

fn choose_mode(
    visible: bool,
    minimized: bool,
    focused: bool,
    allow_suspend: bool,
    capturing: bool,
) -> Mode {
    if capturing || (visible && !minimized && focused) {
        Mode::Normal
    } else if (!visible || minimized) && allow_suspend {
        Mode::Suspend
    } else {
        Mode::LowMemory
    }
}

fn desired_mode(app: &AppHandle) -> Mode {
    let Some(window) = app.get_webview_window("main") else {
        return Mode::Normal;
    };
    choose_mode(
        window.is_visible().unwrap_or(true),
        window.is_minimized().unwrap_or(false),
        window.is_focused().unwrap_or(true),
        app.state::<MainBackgroundState>()
            .allow_suspend
            .load(Ordering::SeqCst),
        app.state::<std::sync::Arc<crate::screen_capture::ScreenCaptureState>>()
            .is_active(),
    )
}

pub fn wake_main(app: &AppHandle) {
    app.state::<MainBackgroundState>()
        .generation
        .fetch_add(1, Ordering::SeqCst);
    apply_mode(app, Mode::Normal);
}

pub fn schedule_background(app: &AppHandle) {
    let state = app.state::<MainBackgroundState>();
    state.generation.fetch_add(1, Ordering::SeqCst);
    if state.worker_running.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    // Coalesce resize/focus events and let lock/capture cleanup finish before suspending.
    std::thread::spawn(move || {
        loop {
            let state = app.state::<MainBackgroundState>();
            let generation = state.generation.load(Ordering::SeqCst);
            std::thread::sleep(Duration::from_secs(2));
            if state.generation.load(Ordering::SeqCst) != generation {
                continue;
            }
            apply_mode(&app, desired_mode(&app));
            state.worker_running.store(false, Ordering::SeqCst);
            // An event arriving while this worker exits must still get its own attempt.
            if state.generation.load(Ordering::SeqCst) != generation {
                schedule_background(&app);
            }
            break;
        }
    });
}

#[tauri::command]
pub fn set_main_background_policy(app: AppHandle, allow_suspend: bool) {
    app.state::<MainBackgroundState>()
        .allow_suspend
        .store(allow_suspend, Ordering::SeqCst);
    schedule_background(&app);
}

#[cfg(not(target_os = "windows"))]
fn apply_mode(_app: &AppHandle, _mode: Mode) {}

#[cfg(target_os = "windows")]
fn apply_mode(app: &AppHandle, requested: Mode) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, TrySuspendCompletedHandler};
    use windows::core::Interface;
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let app = app.clone();
    if let Err(error) = window.with_webview(move |view| unsafe {
        let controller = view.controller();
        let result = (|| -> windows::core::Result<()> {
            let core = controller.CoreWebView2()?;
            let suspend = core.cast::<ICoreWebView2_3>()?;
            // Re-check on the UI thread; a queued background operation must not hide a restored page.
            let mode = if requested == Mode::Normal {
                Mode::Normal
            } else {
                desired_mode(&app)
            };
            suspend.Resume()?;
            if let Ok(memory) = core.cast::<ICoreWebView2_19>() {
                memory.SetMemoryUsageTargetLevel(if mode == Mode::LowMemory {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
                } else {
                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
                })?;
            }
            if mode != Mode::Suspend {
                controller.SetIsVisible(true)?;
                return Ok(());
            }
            controller.SetIsVisible(false)?;
            let generation = app
                .state::<MainBackgroundState>()
                .generation
                .load(Ordering::SeqCst);
            let callback_app = app.clone();
            let callback_core = core.clone();
            let callback_controller = controller.clone();
            let callback_suspend = suspend.clone();
            let handler = TrySuspendCompletedHandler::create(Box::new(move |result, suspended| {
                if callback_app
                    .state::<MainBackgroundState>()
                    .generation
                    .load(Ordering::SeqCst)
                    != generation
                    || desired_mode(&callback_app) != Mode::Suspend
                {
                    // TrySuspend can complete after foreground restoration. Undo that late completion.
                    wake_main(&callback_app);
                    schedule_background(&callback_app);
                } else if result.is_err() || !suspended {
                    let _ = callback_suspend.Resume();
                    let _ = callback_controller.SetIsVisible(true);
                    if let Ok(memory) = callback_core.cast::<ICoreWebView2_19>() {
                        let _ = memory
                            .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
                    }
                }
                Ok(())
            }));
            if let Err(error) = suspend.TrySuspend(&handler) {
                let _ = suspend.Resume();
                let _ = controller.SetIsVisible(true);
                return Err(error);
            }
            Ok(())
        })();
        if let Err(error) = result {
            // Visibility is restored even when an older runtime refuses a memory/suspend API.
            let _ = controller.SetIsVisible(true);
            eprintln!("主页面后台内存策略失败：{error}");
        }
    }) {
        eprintln!("主页面后台调度失败：{error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_suspend_a_visible_unfocused_page_or_live_background_tasks() {
        assert_eq!(choose_mode(true, false, true, true, false), Mode::Normal);
        assert_eq!(
            choose_mode(true, false, false, true, false),
            Mode::LowMemory
        );
        assert_eq!(
            choose_mode(false, false, false, false, false),
            Mode::LowMemory
        );
        assert_eq!(
            choose_mode(true, true, false, false, false),
            Mode::LowMemory
        );
    }

    #[test]
    fn suspend_hidden_idle_page_but_keep_capture_awake() {
        assert_eq!(choose_mode(false, false, false, true, false), Mode::Suspend);
        assert_eq!(choose_mode(true, true, false, true, false), Mode::Suspend);
        assert_eq!(choose_mode(false, false, false, true, true), Mode::Normal);
        assert_eq!(choose_mode(true, true, false, true, true), Mode::Normal);
    }
}
