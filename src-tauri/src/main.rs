#![cfg_attr(
    all(not(debug_assertions), not(feature = "smoke-test")),
    windows_subsystem = "windows"
)]

mod media;
mod model;
mod recording;
use recording::{record_cancel, record_level, record_start, record_stop};

use media::{render_music, render_song, save_music, save_song};
use model::{compose_music, list_models};
use tauri::{WebviewUrl, WebviewWindowBuilder};

// Exercise the actual WebView -> Rust -> HTTP path in both desktop CI jobs.
#[cfg(feature = "smoke-test")]
fn test_models_service() -> std::io::Result<String> {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    let server = TcpListener::bind(("127.0.0.1", 0))?;
    let url = format!("http://{}", server.local_addr()?);
    std::thread::spawn(move || {
        let (mut socket, _) = server.accept().unwrap();
        let mut lines = BufReader::new(&socket).lines().map_while(Result::ok);
        assert_eq!(lines.next().as_deref(), Some("GET /v1/models HTTP/1.1"));
        assert!(
            lines
                .take_while(|line| !line.is_empty())
                .any(|line| line.eq_ignore_ascii_case("authorization: Bearer test-picker"))
        );
        let body = r#"{"data":[{"id":"chat-a"},{"id":"chat-b"}]}"#;
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .unwrap();
    });
    Ok(url)
}

#[cfg(feature = "smoke-test")]
#[tauri::command]
fn smoke_done(app: tauri::AppHandle, error: String) {
    if error.is_empty() {
        println!(
            "PASS: bundled UI, model picker, voice worker, 15s instrumental and vocal renders, lyrics, library and export menu"
        );
        app.exit(0);
    } else {
        eprintln!("Desktop test failed: {error}");
        // AppKit can return a clean exit status after a requested window shutdown.
        // Fail the test process explicitly so CI never accepts a rejected assertion.
        std::process::exit(1);
    }
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(not(feature = "smoke-test"))]
    let builder = {
        use tauri::Manager;
        builder
            .plugin(tauri_plugin_single_instance::init(|app, _, _| {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }))
            .invoke_handler(tauri::generate_handler![
                render_music,
                save_music,
                render_song,
                save_song,
                record_start,
                record_stop,
                record_cancel,
                record_level,
                compose_music,
                list_models
            ])
    };
    #[cfg(feature = "smoke-test")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        render_music,
        save_music,
        render_song,
        save_song,
        record_start,
        record_stop,
        record_cancel,
        record_level,
        compose_music,
        list_models,
        smoke_done
    ]);
    builder
        .setup(|app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("1516音乐助手")
                .inner_size(1320.0, 870.0)
                .min_inner_size(840.0, 620.0)
                .center()
                .on_navigation(|url| {
                    matches!(
                        (url.scheme(), url.host_str()),
                        ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
                    )
                });
            #[cfg(feature = "smoke-test")]
            let window = {
                std::thread::spawn(|| {
                    std::thread::sleep(std::time::Duration::from_secs(45));
                    eprintln!("Timed out while testing the desktop window");
                    std::process::exit(1);
                });
                window
                    .incognito(true)
                    .initialization_script(format!(
                        "window.testService = '{}';",
                        test_models_service()?
                    ))
                    .initialization_script(include_str!("../../tests/desktop-smoke.js"))
            };
            window.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("1516音乐助手启动失败");
}
