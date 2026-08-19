//! Window size/position persistence across launches.
//!
//! Hand-rolled rather than pulling `tauri-plugin-window-state`: this needs ~80
//! lines, no new crate, and no network fetch in a sandboxed build environment.
//!
//! Geometry is stored in **logical** points. Physical pixels looked like the
//! safer choice (the monitor list reports physical, so no conversion needed) but
//! do not survive a round trip on macOS: a window's reported
//! `scale_factor()` is the backing-store scale (2.0 on Retina) while
//! `set_size(PhysicalSize)` resolves against the display *mode* ratio, which on
//! a scaled Retina mode is not 2.0. Saving 1440x823 points and restoring it gave
//! back 1176x686. Logical points round-trip exactly.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    LogicalPosition, LogicalSize, Manager, Runtime, WebviewWindow, WindowEvent,
};

const FILE: &str = "window-state.json";
/// Anything smaller is a minimized/zero-sized artefact, not a real window.
const MIN_SANE: f64 = 400.0;
const SAVE_THROTTLE: Duration = Duration::from_millis(400);

#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
struct Geometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn path<R: Runtime>(window: &WebviewWindow<R>) -> Option<PathBuf> {
    window
        .app_handle()
        .path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join(FILE))
}

/// Applies the saved geometry, if any, and if it still lands on a connected
/// display. Call before showing the window so there's no visible jump.
pub fn restore<R: Runtime>(window: &WebviewWindow<R>, fallback: LogicalSize<f64>) {
    let saved = path(window)
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| serde_json::from_slice::<Geometry>(&bytes).ok())
        .filter(|g| g.width >= MIN_SANE && g.height >= MIN_SANE);

    let Some(geometry) = saved else {
        let _ = window.set_size(fallback);
        let _ = window.center();
        return;
    };
    let _ = window.set_size(LogicalSize::new(geometry.width, geometry.height));
    if on_a_connected_display(window, &geometry) {
        let _ = window.set_position(LogicalPosition::new(geometry.x, geometry.y));
    } else {
        // Saved on a display that's since been unplugged (or the layout moved) —
        // restoring blind would put the window somewhere unreachable.
        let _ = window.center();
    }
}

fn on_a_connected_display<R: Runtime>(window: &WebviewWindow<R>, geometry: &Geometry) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return false;
    };
    monitors.iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let origin = monitor.position().to_logical::<f64>(scale);
        let size = monitor.size().to_logical::<f64>(scale);
        let overlaps_x =
            geometry.x + geometry.width > origin.x && geometry.x < origin.x + size.width;
        // Require the title bar itself to be on-screen, not merely some pixel of
        // the window — otherwise it can be restored un-draggable.
        let title_bar_visible = geometry.y + 40.0 > origin.y && geometry.y < origin.y + size.height;
        overlaps_x && title_bar_visible
    })
}

/// Persists geometry on move/resize (throttled) and once more on close.
pub fn attach<R: Runtime>(window: &WebviewWindow<R>) {
    let handle = window.clone();
    let last_write = Mutex::new(Instant::now() - SAVE_THROTTLE);
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            let mut last = match last_write.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if last.elapsed() < SAVE_THROTTLE {
                return;
            }
            *last = Instant::now();
            save(&handle);
        }
        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => save(&handle),
        _ => {}
    });
}

fn save<R: Runtime>(window: &WebviewWindow<R>) {
    // Fullscreen/minimized report geometry that would be wrong to restore into.
    if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let (Ok(scale), Ok(position), Ok(size)) = (
        window.scale_factor(),
        window.outer_position(),
        window.inner_size(),
    ) else {
        return;
    };
    let position = position.to_logical::<f64>(scale);
    let size = size.to_logical::<f64>(scale);
    if size.width < MIN_SANE || size.height < MIN_SANE {
        return;
    }
    let geometry = Geometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    };
    let Some(file) = path(window) else { return };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec(&geometry) {
        let _ = std::fs::write(file, json);
    }
}
