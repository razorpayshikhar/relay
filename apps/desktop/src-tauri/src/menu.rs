//! The native macOS menu bar.
//!
//! Items that map to in-app behaviour do **not** reimplement it: they carry the
//! id of an existing `apps/web` keymap binding (`apps/web/src/lib/keymap.ts`'s
//! `KEYMAP`) and are forwarded into the webview, where `lib/desktop.ts` hands
//! them to the very same handler a keypress would hit. Accelerators therefore
//! mirror the in-app shortcuts rather than inventing a second, divergent set.
//!
//! Forwarding uses `webview.eval()` to dispatch a DOM `CustomEvent` instead of
//! `AppHandle::emit`, so the frontend needs neither `@tauri-apps/api` as a
//! dependency nor an event capability — see docs/BUILDLOG.md.

use tauri::menu::{AboutMetadata, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Manager, Runtime};

/// DOM event name the frontend listens for (see `apps/web/src/lib/desktop.ts`).
const DOM_EVENT: &str = "relay:menu";
/// Handled natively rather than forwarded — the webview has no keymap entry.
pub const RELOAD_ID: &str = "view.reload";

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let item = |id: &str, text: &str, accel: Option<&str>| {
        let mut builder = MenuItemBuilder::with_id(id, text);
        if let Some(accel) = accel {
            builder = builder.accelerator(accel);
        }
        builder.build(app)
    };

    let about = AboutMetadata {
        name: Some("Relay".into()),
        version: Some(app.package_info().version.to_string()),
        short_version: None,
        authors: None,
        comments: Some(
            "Event-sourced, agent-native work tracker.\n\
             Relay's desktop shell talks to the local Relay server on :4000."
                .into(),
        ),
        copyright: None,
        license: None,
        website: None,
        website_label: None,
        credits: None,
        icon: None,
    };

    let app_menu = SubmenuBuilder::new(app, "Relay")
        .about(Some(about))
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let file_menu = SubmenuBuilder::new(app, "File")
        .item(&item("issue.create", "New Issue", Some("CmdOrCtrl+N"))?)
        .separator()
        .close_window()
        .build()?;

    // Predefined items are load-bearing: on macOS the standard Edit menu is what
    // actually wires ⌘X/⌘C/⌘V/⌘A to the first responder, so text inputs inside
    // the webview only support clipboard editing because these exist.
    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    // Accelerators deliberately match KEYMAP: `cmd+\` is Toggle Sidebar and
    // `cmd+b` is Toggle List/Board in the web app. Putting Toggle Sidebar on
    // ⌘B here (as a generic Mac app would) would have the menu swallow ⌘B and
    // break the in-app board toggle.
    let view_menu = SubmenuBuilder::new(app, "View")
        .item(&item(RELOAD_ID, "Reload", Some("CmdOrCtrl+R"))?)
        .separator()
        .item(&item("sidebar.toggle", "Toggle Sidebar", Some("CmdOrCtrl+\\"))?)
        .item(&item("view.toggleBoard", "Toggle List / Board", Some("CmdOrCtrl+B"))?)
        .separator()
        .fullscreen()
        .build()?;

    // `g`-prefixed chords can't be expressed as macOS accelerators, so these
    // get ⌘1..⌘8 — unused by KEYMAP, so nothing is masked.
    let go_menu = SubmenuBuilder::new(app, "Go")
        .item(&item("nav.inbox", "Inbox", Some("CmdOrCtrl+1"))?)
        .item(&item("nav.myIssues", "My Issues", Some("CmdOrCtrl+2"))?)
        .item(&item("nav.allIssues", "All Issues", Some("CmdOrCtrl+3"))?)
        .item(&item("nav.board", "Board", Some("CmdOrCtrl+4"))?)
        .item(&item("nav.projects", "Projects", Some("CmdOrCtrl+5"))?)
        .item(&item("nav.agents", "Agents", Some("CmdOrCtrl+6"))?)
        .item(&item("nav.reports", "Reports", Some("CmdOrCtrl+7"))?)
        .separator()
        .item(&item("nav.demo", "Demo Control Panel", Some("CmdOrCtrl+8"))?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize_with_text("Zoom")
        .separator()
        .bring_all_to_front()
        .build()?;

    let help_menu = SubmenuBuilder::new(app, "Help")
        .item(&item("help.open", "Keyboard Shortcuts", Some("CmdOrCtrl+/"))?)
        .build()?;

    MenuBuilder::new(app)
        .items(&[
            &app_menu,
            &file_menu,
            &edit_menu,
            &view_menu,
            &go_menu,
            &window_menu,
            &help_menu,
        ])
        .build()
}

/// Forwards a menu id into the webview as a DOM `CustomEvent`.
pub fn forward<R: Runtime>(app: &AppHandle<R>, id: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if id == RELOAD_ID {
        let _ = window.reload();
        return;
    }
    // `id` is one of our own compile-time literals, but serialize it anyway so
    // this can never become a string-concatenation injection if ids ever start
    // carrying data.
    let payload = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
    let _ = window.eval(format!(
        "window.dispatchEvent(new CustomEvent('{DOM_EVENT}',{{detail:{payload}}}))"
    ));
}
