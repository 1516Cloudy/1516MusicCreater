#![cfg_attr(
    all(not(debug_assertions), not(feature = "smoke-test")),
    windows_subsystem = "windows"
)]

mod media;
mod model;

use media::{render_music, save_music};
use model::compose_music;
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[cfg(feature = "smoke-test")]
#[tauri::command]
fn smoke_done(app: tauri::AppHandle, error: String) {
    if error.is_empty() {
        println!("PASS: bundled UI, native preview, 15s composition, library and export menu");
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
                compose_music
            ])
    };
    #[cfg(feature = "smoke-test")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        render_music,
        save_music,
        compose_music,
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
                    .initialization_script(include_str!("../../tests/desktop-smoke.js"))
            };
            window.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("1516音乐助手启动失败");
}
