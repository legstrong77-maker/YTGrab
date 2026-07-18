use std::process::{Child, Command, Stdio};
use std::path::{PathBuf};
use std::fs::File;
use std::env;
use tauri::{AppHandle, Manager};

pub struct ProcessManager {
    node_child: Option<Child>,
    root_dir: PathBuf,
    app_handle: AppHandle,
}

impl ProcessManager {
    pub fn new(app_handle: AppHandle) -> Result<Self, String> {
        let root_dir = find_workspace_root().unwrap_or_else(|| PathBuf::new());
        Ok(Self {
            node_child: None,
            root_dir,
            app_handle,
        })
    }

    pub fn start_services(&mut self) -> Result<(), String> {
        // 1. 偵測是否為生產環境 (檢查 resources/server.exe 是否存在)
        let mut server_exe_path = None;
        for path in &["../resources/server.exe", "resources/server.exe", "server.exe"] {
            if let Some(p) = self.app_handle.path_resolver().resolve_resource(path) {
                if p.exists() {
                    server_exe_path = Some(p);
                    break;
                }
            }
        }

        let mut bin_dir = None;
        for path in &["../resources/bin", "resources/bin", "bin"] {
            if let Some(p) = self.app_handle.path_resolver().resolve_resource(path) {
                if p.exists() {
                    bin_dir = Some(p);
                    break;
                }
            }
        }

        let is_prod = server_exe_path.is_some();

        if is_prod {
            // ==================== 生產環境 (執行編譯後的 exe) ====================
            let server_exe = server_exe_path.unwrap();
            let bin_path = bin_dir.unwrap();
            let prod_working_dir = server_exe.parent().unwrap().to_path_buf();
            let temp_dir = env::temp_dir();
            let node_log = File::create(temp_dir.join("ytgrab-server.log"))
                .map_err(|e| format!("無法建立 server.log: {}", e))?;

            // 設定環境變數 PATH，將 resources/bin 加入其中，這樣子行程能直接呼叫 ffmpeg.exe 與 yt-dlp.exe
            let path_env = env::var("PATH").unwrap_or_default();
            let new_path = format!("{};{}", bin_path.to_string_lossy(), path_env);

            // 啟動 Node.js server.exe
            let mut node_cmd = Command::new(&server_exe);
            node_cmd.current_dir(&prod_working_dir)
                .stdout(Stdio::from(node_log.try_clone().unwrap()))
                .stderr(Stdio::from(node_log))
                .env("PATH", &new_path)
                .env("FFMPEG_DIR", &bin_path); // 傳入 FFmpeg 資料夾給 Node.js

            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                node_cmd.creation_flags(0x08000000); // 隱藏視窗 (CREATE_NO_WINDOW)
            }

            let node_proc = node_cmd.spawn()
                .map_err(|e| format!("無法啟動打包的 Node.js 服務 ({}): {}", server_exe.display(), e))?;
            self.node_child = Some(node_proc);

            println!("[PROD] 已成功啟動包裝服務。FFMPEG_DIR: {}", bin_path.display());
        } else {
            // ==================== 開發環境 (執行原始碼與系統直譯器) ====================
            if self.root_dir.as_os_str().is_empty() {
                return Err("開發模式下找不到專案根目錄（缺少 server.js）".to_string());
            }

            let node_log = File::create(self.root_dir.join("server.log"))
                .map_err(|e| format!("無法建立 server.log: {}", e))?;

            // 1. 啟動 Node.js server.js
            let mut node_cmd = Command::new("node");
            node_cmd.arg("server.js")
                .current_dir(&self.root_dir)
                .stdout(Stdio::from(node_log.try_clone().unwrap()))
                .stderr(Stdio::from(node_log));

            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                node_cmd.creation_flags(0x08000000);
            }

            let node_proc = node_cmd.spawn()
                .map_err(|e| format!("[DEV] 無法啟動 Node.js 服務: {}", e))?;
            self.node_child = Some(node_proc);

            println!("[DEV] 已成功啟動源碼開發服務。");
        }

        Ok(())
    }

    pub fn kill_all(&mut self) {
        if let Some(child) = self.node_child.take() {
            kill_process_tree(child.id());
        }
    }
}

fn kill_process_tree(pid: u32) {
    let mut cmd = Command::new("taskkill");
    cmd.args(&["/F", "/T", "/PID", &pid.to_string()]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let _ = cmd.status();
}

fn find_workspace_root() -> Option<PathBuf> {
    if let Ok(mut dir) = env::current_exe() {
        while dir.pop() {
            if dir.join("server.js").exists() {
                return Some(dir);
            }
        }
    }
    if let Ok(mut dir) = env::current_dir() {
        loop {
            if dir.join("server.js").exists() {
                return Some(dir);
            }
            if !dir.pop() {
                break;
            }
        }
    }
    None
}
