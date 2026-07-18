#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

mod process_manager;

use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use std::net::{SocketAddr, TcpStream};
use tauri::{Manager, WindowEvent};
use process_manager::ProcessManager;

struct AppState {
    pm: Mutex<Option<ProcessManager>>,
}

fn is_port_ready(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(500)).is_ok()
}

fn main() {
    tauri::Builder::default()
        .manage(AppState {
            pm: Mutex::new(None),
        })
        .setup(|app| {
            let app_handle = app.handle();
            
            // 1. 初始化並啟動行程管理服務
            let pm = match ProcessManager::new(app_handle.clone()) {
                Ok(mut manager) => {
                    if let Err(e) = manager.start_services() {
                        eprintln!("啟動背景服務失敗: {}", e);
                        manager.kill_all();
                        std::process::exit(1);
                    }
                    manager
                }
                Err(e) => {
                    eprintln!("行程管理器初始化失敗: {}", e);
                    std::process::exit(1);
                }
            };

            // 2. 將行程管理器寫入 Tauri State
            let state = app.state::<AppState>();
            *state.pm.lock().unwrap() = Some(pm);

            // 3. 異步監控服務埠口 (只需監控 Node.js 的 3000)
            thread::spawn(move || {
                let mut retry_count = 0;
                let max_retries = 60; // 最多等 30 秒
                
                loop {
                    if is_port_ready(3000) {
                        break;
                    }
                    retry_count += 1;
                    if retry_count >= max_retries {
                        eprintln!("超時：服務未能在 30 秒內啟動完成");
                        break;
                    }
                    thread::sleep(Duration::from_millis(500));
                }

                // 4. 當服務就緒，重導向主視窗並顯示，同時關閉啟動畫面
                if let Some(main_window) = app_handle.get_window("main") {
                    let _ = main_window.eval("window.location.replace('http://localhost:3000')");
                    let _ = main_window.show();
                }
                if let Some(splash) = app_handle.get_window("splashscreen") {
                    let _ = splash.close();
                }
            });

            Ok(())
        })
        .on_window_event(|event| {
            // 5. 確保當主視窗關閉時，乾淨地結束所有背景子行程
            if let WindowEvent::Destroyed = event.event() {
                if event.window().label() == "main" {
                    let state = event.window().state::<AppState>();
                    if let Some(ref mut pm_lock) = *state.pm.lock().unwrap() {
                        pm_lock.kill_all();
                    }
                    std::process::exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("Tauri 執行時出錯");
}
