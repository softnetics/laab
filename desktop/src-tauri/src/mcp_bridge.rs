//! `LAAB mcp`: what an AI app runs to reach LAAB. It pipes stdin and stdout
//! to the socket the running app listens on (`mcp.rs`), opening LAAB in the
//! background first if it isn't running.

#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::UnixStream;
#[cfg(unix)]
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(30);

#[cfg(unix)]
pub fn run(args: &[String]) -> i32 {
    let demo = args.iter().any(|a| a == "--demo") || std::env::var_os("LAAB_DEMO").is_some();
    let socket = match crate::paths::Paths::root_for(demo) {
        Ok(root) => crate::paths::mcp_socket(&root),
        Err(e) => {
            eprintln!("LAAB: {e}");
            return 1;
        }
    };
    let mut input = BufReader::new(std::io::stdin());
    // Connect on the first message, so an error can answer it.
    let mut first = String::new();
    match input.read_line(&mut first) {
        Ok(0) | Err(_) => return 0,
        Ok(_) => {}
    }
    let stream = match connect(&socket) {
        Ok(s) => s,
        Err(message) => {
            eprintln!("LAAB: {message}");
            let id = serde_json::from_str::<serde_json::Value>(&first)
                .ok()
                .and_then(|v| v.get("id").cloned())
                .unwrap_or(serde_json::Value::Null);
            let reply = serde_json::json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": message}});
            let mut out = std::io::stdout();
            let _ = writeln!(out, "{reply}");
            let _ = out.flush();
            return 1;
        }
    };
    let mut to_app = match stream.try_clone() {
        Ok(s) => s,
        Err(e) => {
            eprintln!("LAAB: {e}");
            return 1;
        }
    };
    std::thread::spawn(move || {
        if to_app.write_all(first.as_bytes()).is_ok() {
            let _ = std::io::copy(&mut input, &mut to_app);
        }
        let _ = to_app.shutdown(std::net::Shutdown::Write);
    });
    let mut from_app = stream;
    let mut out = std::io::stdout();
    let _ = std::io::copy(&mut from_app, &mut out);
    let _ = out.flush();
    0
}

#[cfg(unix)]
fn connect(socket: &Path) -> Result<UnixStream, String> {
    if let Ok(s) = UnixStream::connect(socket) {
        return Ok(s);
    }
    let launched = bundle().is_some_and(|app| {
        std::process::Command::new("/usr/bin/open")
            .arg("-g")
            .arg(&app)
            .status()
            .is_ok_and(|s| s.success())
    });
    if launched {
        let start = Instant::now();
        while start.elapsed() < WAIT {
            std::thread::sleep(Duration::from_millis(300));
            if let Ok(s) = UnixStream::connect(socket) {
                return Ok(s);
            }
        }
    }
    Err("เชื่อมต่อ LAAB ไม่ได้: เปิด LAAB แล้วเปิด MCP ที่เมนู ⋯ > MCP (Can't reach LAAB: open it and turn on MCP in ⋯ > MCP.)".into())
}

/// `…/LAAB.app` when running from inside an app bundle.
#[cfg(unix)]
fn bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    (macos.ends_with("Contents/MacOS") && app.extension().is_some_and(|e| e == "app"))
        .then(|| app.to_path_buf())
}

#[cfg(target_os = "windows")]
pub fn run(args: &[String]) -> i32 {
    use std::io::{BufRead, Write};
    use std::os::windows::io::AsRawHandle;
    use tokio::io::AsyncWriteExt;
    use tokio::net::windows::named_pipe::ClientOptions;

    let demo = args.iter().any(|a| a == "--demo") || std::env::var_os("LAAB_DEMO").is_some();
    let Ok(root) = crate::paths::Paths::root_for(demo) else {
        return 1;
    };
    let path = crate::paths::mcp_socket(&root);
    let mut first = String::new();
    match std::io::stdin().lock().read_line(&mut first) {
        Ok(0) | Err(_) => return 0,
        Ok(_) => {}
    }
    let Ok(runtime) = tokio::runtime::Runtime::new() else {
        return 1;
    };
    let code = runtime.block_on(async {
        let open = || -> std::io::Result<_> {
            let pipe = ClientOptions::new().open(&path)?;
            crate::windows_pipe::verify_server(pipe.as_raw_handle())?;
            Ok(pipe)
        };
        let pipe = match open() {
            Ok(pipe) => Some(pipe),
            Err(_) => {
                let launched = std::env::current_exe()
                    .ok()
                    .and_then(|exe| {
                        let mut command = std::process::Command::new(exe);
                        command
                            .arg("--background")
                            .stdin(std::process::Stdio::null())
                            .stdout(std::process::Stdio::null())
                            .stderr(std::process::Stdio::null());
                        if demo {
                            command.arg("--demo");
                        }
                        command.spawn().ok()
                    })
                    .is_some();
                let start = Instant::now();
                let mut pipe = None;
                while launched && start.elapsed() < WAIT {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    if let Ok(p) = open() {
                        pipe = Some(p);
                        break;
                    }
                }
                pipe
            }
        };
        let Some(pipe) = pipe else {
            let id = serde_json::from_str::<serde_json::Value>(&first)
                .ok()
                .and_then(|v| v.get("id").cloned())
                .unwrap_or(serde_json::Value::Null);
            let reply = serde_json::json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,
                "message":"Can't reach LAAB. Open LAAB and enable MCP in the ⋯ menu."}});
            let _ = writeln!(std::io::stdout(), "{reply}");
            return 1;
        };
        let (mut read, mut write) = tokio::io::split(pipe);
        let send = async {
            write.write_all(first.as_bytes()).await?;
            let mut input = tokio::io::stdin();
            tokio::io::copy(&mut input, &mut write).await?;
            // Named pipes have no write-half close. Tell the server to finish
            // pending replies and close the pipe when stdin reaches EOF.
            write.write_all(b"\0LAAB_EOF\n").await
        };
        let receive = async {
            let mut output = tokio::io::stdout();
            tokio::io::copy(&mut read, &mut output).await?;
            output.flush().await
        };
        tokio::pin!(send, receive);
        tokio::select! {
            _ = &mut receive => {},
            result = &mut send => {
                if result.is_ok() { let _ = receive.await; }
            }
        }
        0
    });
    runtime.shutdown_background();
    code
}

#[cfg(not(any(unix, target_os = "windows")))]
pub fn run(_args: &[String]) -> i32 {
    1
}
