// Relay desktop shell — a plain native window wrapping the existing apps/web
// frontend. No custom commands/IPC yet: the web app talks to apps/server
// directly over http://localhost:4000 exactly as it does in the browser.
// macOS-only for this hackathon build; no Windows/Linux packaging attempted.

fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Relay desktop shell");
}
