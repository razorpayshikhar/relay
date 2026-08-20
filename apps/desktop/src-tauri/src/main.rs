// Relay desktop shell — a native macOS app around the existing `apps/web`
// frontend. macOS-only for this hackathon build; no signing, no notarization,
// no auto-update, and the backend (`apps/server` on :4000) still runs as a
// separate process — see docs/BUILDLOG.md's "Desktop (Tauri)" section.
//
// The window is built in Rust rather than declared in `tauri.conf.json` because
// its URL differs per profile: dev loads Vite's `devUrl` (whose proxy already
// reaches :4000), while release loads the in-process loopback bridge that serves
// the bundled frontend and proxies the API upstream (see bridge.rs).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod menu;
mod window_state;

use tauri::utils::config::Color;
use tauri::webview::PageLoadEvent;
use tauri::{LogicalSize, TitleBarStyle, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// `--paper` from apps/web/src/styles/tokens.css, Atelier dark theme — the same
/// value `AppShell` paints, so the transparent title bar reads as one surface
/// with the content instead of showing a seam. Dark is the app's default theme;
/// a window opened while the persisted theme is light repaints in `INIT_SCRIPT`
/// before first layout.
const CANVAS: Color = Color(0x12, 0x12, 0x14, 0xff);
const DEFAULT_SIZE: (f64, f64) = (1440.0, 900.0);
const MIN_SIZE: (f64, f64) = (960.0, 620.0);
const DEV_URL_FALLBACK: &str = "http://localhost:5173";

/// Runs before any page script. Paints the document background dark *before*
/// first layout — `tokens.css` is imported from the JS bundle, so without this
/// the first painted frame is white even once the window is visible. Also flags
/// the runtime for `apps/web`'s `lib/desktop.ts`.
/// Mirrors `--paper` for both Atelier themes, and the `relay:theme` storage key
/// that `apps/web/src/lib/theme.ts` persists. Reading it here means a window
/// reopened in light mode does not flash dark before React mounts.
const INIT_SCRIPT: &str = r#"
;(function () {
  window.__RELAY_DESKTOP__ = true;
  var PAPER = { dark: '#121214', light: '#fbfaf7' };
  var theme = 'dark';
  try {
    if (localStorage.getItem('relay:theme') === 'light') theme = 'light';
  } catch (e) {
    /* storage blocked — fall back to the default theme */
  }
  var paint = function () {
    var html = document.documentElement;
    if (!html) return;
    html.style.background = PAPER[theme];
    html.style.colorScheme = theme;
  };
  paint();
  document.addEventListener('DOMContentLoaded', paint);
})();
"#;

fn main() {
    tauri::Builder::default()
        .menu(menu::build)
        .on_menu_event(|app, event| menu::forward(app, event.id().as_ref()))
        .invoke_handler(tauri::generate_handler![set_attention_badge])
        .setup(|app| {
            let handle = app.handle().clone();
            let url = start_origin(&handle)?;
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Relay")
                .inner_size(DEFAULT_SIZE.0, DEFAULT_SIZE.1)
                .min_inner_size(MIN_SIZE.0, MIN_SIZE.1)
                // `Transparent` (not `Overlay`): the traffic lights sit on a
                // title bar painted in the app's own canvas colour, so the
                // chrome reads as dark-native without content sliding under it
                // and colliding with the sidebar header / live-status dot.
                .title_bar_style(TitleBarStyle::Transparent)
                .hidden_title(true)
                .background_color(CANVAS)
                .initialization_script(INIT_SCRIPT)
                .on_navigation(allow_navigation)
                // Revealed once the frontend has painted, so the webview's
                // white-first-frame happens off screen. (Tauri's
                // `background_color` covers the NSWindow but is documented as
                // not implemented for the webview layer on macOS.)
                .visible(false)
                .on_page_load(|window, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        reveal_window(&window);
                    }
                })
                .build()?;

            window_state::restore(&window, LogicalSize::new(DEFAULT_SIZE.0, DEFAULT_SIZE.1));
            window_state::attach(&window);

            // Backstop in case the load never finishes (e.g. the dev server
            // isn't up yet) — a permanently invisible window looks like a crash.
            let backstop = window.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(4000));
                reveal_window(&backstop);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Relay desktop shell");
}

fn reveal_window(window: &WebviewWindow) {
    if window.is_visible().unwrap_or(false) {
        return;
    }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Resolves the origin the webview should load, starting the loopback bridge in
/// release builds.
fn start_origin(app: &tauri::AppHandle) -> Result<Url, Box<dyn std::error::Error>> {
    if cfg!(dev) {
        let configured = app.config().build.dev_url.clone();
        return Ok(match configured {
            Some(url) => url,
            None => DEV_URL_FALLBACK.parse()?,
        });
    }
    let port = bridge::start(app.clone())?;
    Ok(format!("http://localhost:{port}").parse()?)
}

/// Keeps in-app navigation inside the window and sends everything else to the
/// user's browser — a demo link to a GitHub PR should not replace the app UI
/// with a page that has no way back.
fn allow_navigation(url: &Url) -> bool {
    let local_host = matches!(url.host_str(), Some("localhost") | Some("127.0.0.1"));
    let internal = match url.scheme() {
        "tauri" | "about" | "blob" | "data" => true,
        "http" | "https" => local_host,
        _ => false,
    };
    if !internal {
        open_externally(url.as_str());
    }
    internal
}

fn open_externally(url: &str) {
    // `open(1)` instead of tauri-plugin-opener: one macOS-only call, no extra
    // crate and no capability file to maintain for this build.
    let _ = std::process::Command::new("open").arg(url).spawn();
}

/// Mirrors the Inbox count onto the Dock icon. Called from the frontend's
/// desktop bridge (`apps/web/src/lib/desktop.ts`).
#[tauri::command]
fn set_attention_badge(window: WebviewWindow, count: i64) {
    let _ = window.set_badge_count(if count > 0 { Some(count) } else { None });
}
