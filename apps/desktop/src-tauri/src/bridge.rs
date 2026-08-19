//! A loopback HTTP origin for the *packaged* app.
//!
//! Why this exists: `apps/web` talks to the backend with **relative** URLs
//! (`fetch('/api/items')`, `new WebSocket('ws://'+location.host+'/ws')`) and
//! relies on Vite's dev proxy to reach `apps/server` on :4000 — see
//! `apps/web/vite.config.ts`. In a packaged Tauri app the page is served from
//! the `tauri://localhost` custom scheme, so those relative URLs resolve to
//! `tauri://localhost/api/...` (404 from the asset protocol), and rewriting
//! them to `http://localhost:4000` instead trips WKWebView's CORS check —
//! `apps/server` sends no `Access-Control-Allow-Origin` and this task must not
//! modify it. Either way the built `.app` shows a UI with no data.
//!
//! So the release build serves the bundled frontend itself, over http on
//! loopback, and proxies `/api`, `/webhooks` and `/ws` upstream to :4000 —
//! exactly the routes and semantics of the Vite dev proxy. The page origin is
//! then `http://localhost:<port>`, everything is same-origin, CORS never
//! applies, the WebSocket upgrade works, and **`apps/web` needs no changes at
//! all** for the packaged build.
//!
//! Assets come from `AssetResolver`, i.e. the very same bytes `tauri://` would
//! have served (embedded in the binary by `tauri-build` from `frontendDist`),
//! so there's no second copy of the frontend to keep in sync.
//!
//! Dev mode doesn't use any of this: it loads `devUrl` (:5173) and Vite's own
//! proxy handles the same routes.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::thread;
use tauri::{AppHandle, Runtime};

/// The separately-running `apps/server` (Fastify + Postgres). Not bundled —
/// documented, accepted limitation (see docs/BUILDLOG.md).
const UPSTREAM: &str = "127.0.0.1:4000";
/// Mirrors the proxy table in `apps/web/vite.config.ts`.
const PROXY_PREFIXES: [&str; 3] = ["/api", "/webhooks", "/ws"];
const PORT_RANGE: std::ops::Range<u16> = 5273..5293;
const MAX_HEAD: usize = 32 * 1024;

/// Binds the bridge and starts its accept loop on a background thread.
/// Returns the port actually bound.
pub fn start<R: Runtime>(app: AppHandle<R>) -> std::io::Result<u16> {
    let (listener, port) = bind()?;
    thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(conn) = conn else { continue };
            let app = app.clone();
            // One thread per connection: this serves exactly one webview on
            // loopback, so the connection count is a handful, not a fleet.
            thread::spawn(move || {
                let _ = conn.set_nodelay(true);
                if let Err(err) = serve(&app, conn) {
                    eprintln!("[relay-bridge] connection error: {err}");
                }
            });
        }
    });
    Ok(port)
}

fn bind() -> std::io::Result<(TcpListener, u16)> {
    for port in PORT_RANGE {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            return Ok((listener, port));
        }
    }
    // Every preferred port taken (another Relay instance?) — take any free one.
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

fn serve<R: Runtime>(app: &AppHandle<R>, mut client: TcpStream) -> std::io::Result<()> {
    let head = read_head(&mut client)?;
    if head.is_empty() {
        return Ok(());
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let target = head
        .split("\r\n")
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .unwrap_or("/")
        .to_string();

    if is_proxied(&target) {
        let upgrade = head.to_ascii_lowercase().contains("upgrade: websocket");
        return proxy(client, &head, upgrade);
    }
    serve_asset(app, client, &target)
}

fn is_proxied(target: &str) -> bool {
    PROXY_PREFIXES.iter().any(|prefix| {
        target == *prefix
            || target.starts_with(&format!("{prefix}/"))
            || target.starts_with(&format!("{prefix}?"))
    })
}

/// Reads exactly up to (and including) the blank line that ends the request
/// head, one byte at a time so we never swallow body bytes we'd have to
/// re-inject into the proxy stream. Heads are ~1KB; this is not a hot path.
fn read_head(client: &mut TcpStream) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    while buf.len() < MAX_HEAD {
        if client.read(&mut byte)? == 0 {
            break;
        }
        buf.push(byte[0]);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    Ok(buf)
}

fn proxy(mut client: TcpStream, head: &str, upgrade: bool) -> std::io::Result<()> {
    let mut upstream = match TcpStream::connect(UPSTREAM) {
        Ok(stream) => stream,
        Err(err) => {
            // The backend isn't running. Answer with a real 502 + JSON so the
            // web app's `handle()` rejects immediately with a useful message,
            // instead of the request hanging or failing opaquely.
            let body = format!(
                "{{\"error\":\"Relay desktop: no backend at http://{UPSTREAM} ({err}). \
                 Start it with `pnpm db:up && pnpm --filter @relay/server dev`.\"}}"
            );
            return respond(&mut client, 502, "application/json", body.as_bytes(), None);
        }
    };
    upstream.set_nodelay(true)?;
    // A WebSocket upgrade must reach fastify byte-for-byte. Plain requests get
    // `Connection: close` so upstream ends the response by closing, which lets
    // the dumb byte pump below terminate without parsing response framing —
    // and stops the browser from reusing a connection that is pinned upstream.
    let forwarded = if upgrade {
        head.to_string()
    } else {
        force_connection_close(head)
    };
    upstream.write_all(forwarded.as_bytes())?;
    upstream.flush()?;
    pump(client, upstream)
}

fn force_connection_close(head: &str) -> String {
    let mut out = String::with_capacity(head.len() + 24);
    for line in head.split("\r\n") {
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("connection:") || lower.starts_with("keep-alive:") {
            continue;
        }
        if line.is_empty() {
            out.push_str("Connection: close\r\n\r\n");
            break;
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out
}

/// Copies bytes both ways until either side hangs up. Framing-agnostic, so the
/// same code path carries plain HTTP responses (chunked or not) and the full
/// duplex lifetime of a WebSocket connection.
fn pump(client: TcpStream, upstream: TcpStream) -> std::io::Result<()> {
    let mut client_read = client.try_clone()?;
    let mut upstream_write = upstream.try_clone()?;
    let uplink = thread::spawn(move || {
        let _ = std::io::copy(&mut client_read, &mut upstream_write);
        let _ = upstream_write.shutdown(Shutdown::Write);
    });

    let mut upstream_read = upstream;
    let mut client_write = client;
    let _ = std::io::copy(&mut upstream_read, &mut client_write);
    // Tearing both sockets down unblocks the uplink thread's pending read.
    let _ = client_write.shutdown(Shutdown::Both);
    let _ = upstream_read.shutdown(Shutdown::Both);
    let _ = uplink.join();
    Ok(())
}

fn serve_asset<R: Runtime>(
    app: &AppHandle<R>,
    mut client: TcpStream,
    target: &str,
) -> std::io::Result<()> {
    let path = target.split(['?', '#']).next().unwrap_or("/");
    match app.asset_resolver().get(path.to_string()) {
        // `no-store`: the bundle is regenerated on every `tauri build`, and a
        // stale cached index.html in the webview would silently pin an old UI.
        Some(asset) => respond(
            &mut client,
            200,
            &asset.mime_type,
            &asset.bytes,
            Some("Cache-Control: no-store"),
        ),
        None => respond(&mut client, 404, "text/plain; charset=utf-8", b"not found", None),
    }
}

fn respond(
    client: &mut TcpStream,
    status: u16,
    mime: &str,
    body: &[u8],
    extra: Option<&str>,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "OK",
    };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(extra) = extra {
        head.push_str(extra);
        head.push_str("\r\n");
    }
    head.push_str("\r\n");
    client.write_all(head.as_bytes())?;
    client.write_all(body)?;
    client.flush()?;
    let _ = client.shutdown(Shutdown::Write);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxies_only_the_backend_routes() {
        for target in ["/api", "/api/items", "/api/items?team=PAY", "/webhooks/github", "/ws"] {
            assert!(is_proxied(target), "{target} should be proxied");
        }
        for target in ["/", "/index.html", "/assets/index-abc.js", "/apixyz", "/wsfoo"] {
            assert!(!is_proxied(target), "{target} should be served locally");
        }
    }

    #[test]
    fn rewrites_connection_header_without_touching_the_rest() {
        let head = "GET /api/items HTTP/1.1\r\nHost: localhost:5273\r\n\
                    Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n\
                    x-relay-user: shikhar\r\n\r\n";
        let out = force_connection_close(head);
        assert!(out.starts_with("GET /api/items HTTP/1.1\r\n"));
        assert!(out.contains("x-relay-user: shikhar\r\n"));
        assert!(out.ends_with("Connection: close\r\n\r\n"));
        assert!(!out.to_ascii_lowercase().contains("keep-alive"));
    }
}
