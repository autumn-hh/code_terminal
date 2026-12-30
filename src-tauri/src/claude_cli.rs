//! One headless process per turn. Only validated flags reach npm's .cmd shim.
use super::super::codex_sessions::{configure_history_process, HistoryProcess};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use uuid::Uuid;

pub(super) fn available(provider: &str) -> bool {
    command(provider).is_ok()
}

fn command(provider: &str) -> Result<Command, String> {
    if provider != "codex" && !super::LOCAL_PROVIDERS.contains(&provider) {
        return Err("不支持的 CLI".into());
    }
    // Resolve from absolute PATH entries, never from the project working directory.
    let path = std::env::var_os("PATH").unwrap_or_default();
    #[cfg(windows)]
    let names = [format!("{provider}.exe"), format!("{provider}.cmd")];
    #[cfg(not(windows))]
    let names = [provider];
    for dir in std::env::split_paths(&path).filter(|dir| dir.is_absolute()) {
        for name in &names {
            let file = dir.join(name);
            if file.is_file() {
                return Ok(Command::new(file));
            }
        }
    }
    Err(format!(
        "找不到 {provider}，请确认已安装且工作台进程的 PATH 包含它。"
    ))
}

#[derive(Default)]
struct Reply {
    streamed: bool,
    fallback: String,
    session: String,
}

impl Reply {
    fn receive_gemini(
        &mut self,
        msg: Value,
        emit: &mut impl FnMut(String),
    ) -> Result<bool, String> {
        match msg["type"].as_str() {
            Some("init") => {
                if msg["session_id"].as_str() != Some(self.session.as_str()) {
                    return Err("Gemini CLI 返回的会话 ID 与请求不一致".into());
                }
            }
            Some("message") if msg["role"] == "assistant" => {
                if let Some(text) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    if msg["delta"] == true {
                        self.streamed = true;
                        emit(text.to_owned());
                    } else {
                        self.fallback = text.to_owned();
                    }
                }
            }
            Some("error") if msg["severity"] == "warning" => {}
            Some("result") if msg["status"] == "success" => {
                if !self.streamed && !self.fallback.is_empty() {
                    emit(std::mem::take(&mut self.fallback));
                }
                return Ok(true);
            }
            Some("error" | "result") => {
                return Err(msg["error"]["message"]
                    .as_str()
                    .or_else(|| msg["message"].as_str())
                    .unwrap_or("Gemini CLI 请求失败，请检查登录和模型配置")
                    .chars()
                    .take(500)
                    .collect());
            }
            _ => {}
        }
        Ok(false)
    }

    fn receive(&mut self, msg: Value, emit: &mut impl FnMut(String)) -> Result<bool, String> {
        match msg["type"].as_str() {
            Some("error") => {
                return Err(msg["message"]
                    .as_str()
                    .or_else(|| msg["error"]["message"].as_str())
                    .unwrap_or("CLI 请求失败")
                    .chars()
                    .take(500)
                    .collect())
            }
            // DSH emits bounded intermediate text, then the complete final answer.
            Some("final") => {
                if msg["reason"]["kind"] != "completed" {
                    return Err(msg["reason"]["error"]["message"]
                        .as_str()
                        .unwrap_or("DSH 未完成任务")
                        .chars()
                        .take(500)
                        .collect());
                }
                self.session = dsh_session(msg["sessionId"].as_str().unwrap_or_default())?;
                let text = msg["text"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or("DSH 未返回文本")?;
                emit(text.to_owned());
                return Ok(true);
            }
            Some("stream_event") => {
                let delta = &msg["event"]["delta"];
                if delta["type"] == "text_delta" {
                    if let Some(text) = delta["text"].as_str().filter(|s| !s.is_empty()) {
                        self.streamed = true;
                        emit(text.to_owned());
                    }
                }
            }
            Some("assistant") if !self.streamed => {
                if let Some(blocks) = msg["message"]["content"].as_array() {
                    self.fallback = blocks
                        .iter()
                        .filter(|b| b["type"] == "text")
                        .filter_map(|b| b["text"].as_str())
                        .collect();
                }
            }
            Some("result") => {
                let result = msg["result"].as_str().filter(|s| !s.is_empty());
                if msg["is_error"] == true || msg["subtype"] != "success" {
                    let detail = result
                        .or_else(|| msg["errors"][0].as_str())
                        .unwrap_or("请在主机终端检查登录和模型配置");
                    return Err(format!(
                        "CLI：{}",
                        detail.chars().take(500).collect::<String>()
                    ));
                }
                if !self.streamed {
                    let text = result.unwrap_or(&self.fallback);
                    if text.is_empty() {
                        return Err("CLI 未返回文本。".into());
                    }
                    emit(text.to_owned());
                }
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    }
}

fn dsh_session(id: &str) -> Result<String, String> {
    let uuid = id
        .strip_prefix("session-")
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("无效的 DSH 会话 ID")?;
    Ok(format!("session-{uuid}"))
}

pub(super) fn valid_gemini_model(model: &str) -> bool {
    model.len() <= 128
        && model
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && model
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
}

pub(super) fn valid_options(provider: &str, model: &str, effort: &str) -> bool {
    match provider {
        "claude" => {
            matches!(model, "" | "sonnet" | "opus" | "haiku")
                && matches!(effort, "" | "low" | "medium" | "high" | "xhigh" | "max")
        }
        "grok" => model.is_empty() && matches!(effort, "" | "low" | "medium" | "high"),
        "dsh" => model.is_empty() && effort.is_empty(),
        "gemini" => effort.is_empty() && (model.is_empty() || valid_gemini_model(model)),
        _ => false,
    }
}

fn claude_permissions(approval: &str) -> &'static [&'static str] {
    match approval {
        "room_full" => &["--permission-mode", "bypassPermissions", "--no-session-persistence"],
        "yolo" => &["--permission-mode", "bypassPermissions"],
        // dontAsk alone still permits tools approved by local settings.
        "plan" => &["--permission-mode", "dontAsk", "--restricted", "--strict-mcp-config",
            "--tools", "Read,Glob,Grep", "--no-session-persistence"],
        _ => &["--permission-mode", "dontAsk"],
    }
}

// Gemini's headless CLI resolves @files within its workspace. Only expose a
// private staging directory for this turn, never the shared uploads root.
struct GeminiImages {
    dir: std::path::PathBuf,
    names: Vec<String>,
}

impl Drop for GeminiImages {
    fn drop(&mut self) {
        for name in &self.names {
            let _ = std::fs::remove_file(self.dir.join(name));
        }
        let _ = std::fs::remove_dir(&self.dir);
    }
}

fn image_parts(url: &str) -> Result<(&str, &str), String> {
    url.strip_prefix("data:")
        .and_then(|s| s.split_once(";base64,"))
        .filter(|(mime, data)| matches!(*mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") && !data.is_empty())
        .ok_or_else(|| "无效的图片数据".to_owned())
}

impl GeminiImages {
    fn stage(images: &[String]) -> Result<Self, String> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let dir = std::env::temp_dir().join(format!("room-images-{}", Uuid::new_v4()));
        if !dir.is_absolute() || dir.to_string_lossy().contains([',', '%', '!', '"', '\n', '\r']) {
            return Err("Gemini CLI 不支持当前临时目录路径".into());
        }
        let builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        let mut builder = builder;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir).map_err(|e| format!("无法创建图片临时目录：{e}"))?;
        let mut files = Self { dir, names: Vec::new() };
        for url in images {
            let (mime, data) = image_parts(url)?;
            let bytes = STANDARD.decode(data).map_err(|_| "无法解码图片")?;
            let name = format!("{}.{}", Uuid::new_v4(), &mime[6..]);
            let mut file = std::fs::File::create_new(files.dir.join(&name))
                .map_err(|e| format!("无法创建图片：{e}"))?;
            files.names.push(name);
            file.write_all(&bytes).map_err(|e| format!("无法写入图片：{e}"))?;
        }
        Ok(files)
    }

    fn prompt(&self, text: &str) -> String {
        let mut prompt = String::new();
        for name in &self.names {
            prompt.push_str(&format!("@{name}\n"));
        }
        // Gemini also expands mentions from quoted history and model replies.
        prompt.push_str(&text.replace('@', "\\@"));
        prompt
    }
}

fn claude_prompt(text: &str, images: &[String]) -> Result<String, String> {
    use serde_json::json;
    let mut content = Vec::new();
    for url in images {
        let (mime, data) = image_parts(url)?;
        content.push(json!({"type":"image","source":{"type":"base64","media_type":mime,"data":data}}));
    }
    content.push(json!({"type":"text","text":text}));
    let message = json!({"type":"user","message":{"role":"user","content":content}});
    Ok(format!("{message}\n"))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn run(
    provider: &str,
    cwd: &str,
    id: &str,
    resume: bool,
    text: &str,
    images: &[String],
    model: &str,
    effort: &str,
    approval: &str,
    cancel: &AtomicBool,
    mut emit: impl FnMut(String),
) -> Result<String, String> {
    if !valid_options(provider, model, effort)
        || !(matches!(approval, "default" | "plan" | "auto_edit" | "yolo")
            || (provider == "claude" && approval == "room_full"))
    {
        return Err("无效的 CLI、模型或强度".into());
    }
    if cancel.load(Ordering::Acquire) {
        return Err("已中断".into());
    }
    let mut cmd = command(provider)?;
    let staged;
    let prompt = match provider {
        _ if images.is_empty() => text.to_owned(),
        "claude" => {
            cmd.args(["--input-format", "stream-json"]);
            claude_prompt(text, images)?
        }
        "gemini" => {
            staged = GeminiImages::stage(images)?;
            cmd.arg("--include-directories").arg(&staged.dir);
            staged.prompt(text)
        }
        _ => return Err(format!("{provider} 不支持图片输入")),
    };
    configure_history_process(&mut cmd);
    cmd.current_dir(cwd);
    let mut reply = Reply::default();
    if provider == "dsh" {
        cmd.args([
            "headless",
            "--json",
            "--permission-mode",
            "read-only",
            "--approval-policy",
            "never",
        ]);
        if resume {
            cmd.args(["--session-id", &dsh_session(id)?]);
        }
        cmd.arg("-");
    } else {
        reply.session = Uuid::parse_str(id)
            .map_err(|_| "无效的会话 ID")?
            .to_string();
        if provider == "gemini" {
            // Piped stdin selects headless mode and keeps prompts out of cmd.exe arguments.
            cmd.args([
                "--output-format",
                "stream-json",
                "--approval-mode",
                approval,
            ]);
        } else {
            if provider == "grok" {
                cmd.args(["-p", "--output-format", "streaming-messages-json"]);
            } else {
                cmd.args(["--print", "--verbose", "--output-format", "stream-json"]);
            }
            cmd.arg("--include-partial-messages");
            if provider == "claude" {
                cmd.args(claude_permissions(approval));
            } else {
                cmd.args(["--permission-mode", "dontAsk"]);
            }
        }
        cmd.args([
            if resume { "--resume" } else { "--session-id" },
            &reply.session,
        ]);
        if !model.is_empty() {
            cmd.args(["--model", model]);
        }
        if !effort.is_empty() {
            cmd.args([
                if provider == "grok" {
                    "--reasoning-effort"
                } else {
                    "--effort"
                },
                effort,
            ]);
        }
    }
    let mut child = HistoryProcess(
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动 {provider}：{e}"))?,
    );
    let mut input = child.0.stdin.take().unwrap();
    let mut output = BufReader::new(child.0.stdout.take().unwrap());
    // Either pipe can block. The controlling thread must still be able to drop the process tree.
    thread::spawn(move || {
        let _ = input.write_all(prompt.as_bytes());
    });
    let (tx, rx) = mpsc::sync_channel(32);
    thread::spawn(move || loop {
        let mut line = Vec::new();
        match output
            .by_ref()
            .take(super::MAX_LINE)
            .read_until(b'\n', &mut line)
        {
            Ok(n) if n > 0 && (n as u64) < super::MAX_LINE => {}
            _ => break,
        }
        if let Ok(msg) = serde_json::from_slice::<Value>(&line) {
            if tx.send(msg).is_err() {
                break;
            }
        }
    });
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err("已中断".into());
        }
        match rx.recv_timeout(Duration::from_millis(80)) {
            Ok(msg) => {
                let done = if provider == "gemini" {
                    reply.receive_gemini(msg, &mut emit)?
                } else {
                    reply.receive(msg, &mut emit)?
                };
                if done {
                    // Let the CLI flush its transcript without waiting indefinitely
                    // for stdout inherited by a background helper.
                    for _ in 0..50 {
                        if cancel.load(Ordering::Acquire)
                            || matches!(child.0.try_wait(), Ok(Some(_)))
                        {
                            break;
                        }
                        thread::sleep(Duration::from_millis(20));
                    }
                    return Ok(reply.session);
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => {
                if provider == "claude" && matches!(approval, "yolo" | "room_full") {
                    return Err("Claude 提前退出，请检查工作台主机的登录、CLI 版本和策略是否允许 bypassPermissions，或切回默认权限重试。".into());
                }
                if provider == "gemini" {
                    return Err("Gemini CLI 提前退出，请在该项目终端运行 gemini，检查登录、工作区信任和 CLI 版本。".into());
                }
                return Err(format!(
                    "{provider} 提前退出，请在工作台主机终端检查登录、模型和强度设置。"
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_images_share_one_json_line_with_user_text() {
        let images = ["data:image/png;base64,YQ==".into(), "data:image/jpeg;base64,Yg==".into()];
        let text = "看看这两张图片\n\"换行\"";
        let input = claude_prompt(text, &images).unwrap();
        assert_eq!(input.lines().count(), 1);
        assert!(input.ends_with('\n'));
        let msg: Value = serde_json::from_str(&input).unwrap();
        assert_eq!(msg["type"], "user");
        let content = &msg["message"]["content"];
        assert_eq!(content[0]["source"], json!({"type":"base64","media_type":"image/png","data":"YQ=="}));
        assert_eq!(content[1]["source"]["media_type"], "image/jpeg");
        assert_eq!(content[2]["text"], text);
        assert!(claude_prompt(text, &["file:///image.jpg".into()]).is_err());
    }

    #[test]
    fn gemini_images_are_private_and_removed_after_the_turn() {
        let images = ["data:image/png;base64,YQ==".into(), "data:image/webp;base64,Yg==".into()];
        let files = GeminiImages::stage(&images).unwrap();
        let dir = files.dir.clone();
        let prompt = files.prompt("@extra.png @secret");
        assert_eq!(prompt, format!("@{}\n@{}\n\\@extra.png \\@secret", files.names[0], files.names[1]));
        assert_eq!(std::fs::read(dir.join(&files.names[0])).unwrap(), b"a");
        assert_eq!(std::fs::read(dir.join(&files.names[1])).unwrap(), b"b");
        drop(files);
        assert!(!dir.exists());
    }

    #[test]
    fn claude_permission_flags_keep_room_sessions_ephemeral() {
        assert_eq!(claude_permissions("default"), ["--permission-mode", "dontAsk"]);
        assert_eq!(claude_permissions("yolo"), ["--permission-mode", "bypassPermissions"]);
        assert_eq!(claude_permissions("room_full"), ["--permission-mode", "bypassPermissions", "--no-session-persistence"]);
        assert!(claude_permissions("plan").contains(&"Read,Glob,Grep"));
        assert!(claude_permissions("plan").contains(&"--no-session-persistence"));
    }

    #[test]
    fn gemini_validates_model_before_spawning() {
        assert!(valid_options("gemini", "", ""));
        assert!(valid_options("gemini", "gemini-2.5-pro", ""));
        assert!(!valid_options("gemini", "auto", "high"));
        for id in ["--yolo", "auto&exit", "%TEMP%", "a b", "a\nb", "a/b"] {
            assert!(!valid_options("gemini", id, ""));
        }
    }

    #[test]
    fn gemini_only_emits_assistant_text_once() {
        let session = Uuid::new_v4().to_string();
        let mut reply = Reply {
            session: session.clone(),
            ..Default::default()
        };
        let mut out = String::new();
        let mut emit = |s: String| out.push_str(&s);
        for event in [
            json!({"type":"init","session_id":session}),
            json!({"type":"message","role":"user","content":"prompt"}),
            json!({"type":"message","role":"assistant","content":"答","delta":true}),
            json!({"type":"tool_result","output":"hidden"}),
            json!({"type":"error","severity":"warning","message":"retry"}),
            json!({"type":"message","role":"assistant","content":"案","delta":true}),
            json!({"type":"message","role":"assistant","content":"答案"}),
        ] {
            assert!(!reply.receive_gemini(event, &mut emit).unwrap());
        }
        assert!(reply
            .receive_gemini(json!({"type":"result","status":"success"}), &mut emit)
            .unwrap());
        assert_eq!(out, "答案");
        assert_eq!(reply.session, session);
        assert!(reply
            .receive_gemini(
                json!({"type":"init","session_id":"other"}),
                &mut |_| panic!()
            )
            .is_err());
        assert_eq!(
            reply
                .receive_gemini(
                    json!({"type":"result","status":"error","error":{"message":"未登录"}}),
                    &mut |_| panic!()
                )
                .unwrap_err(),
            "未登录"
        );
    }

    #[test]
    fn dsh_returns_final_text_once_and_retains_session() {
        let mut reply = Reply::default();
        let id = format!("session-{}", Uuid::new_v4());
        let mut out = String::new();
        for msg in [
            json!({"type":"thinking","text":"hidden"}),
            json!({"type":"text","text":"part"}),
            json!({"type":"final","text":"part 2","reason":{"kind":"completed"},"sessionId":id}),
        ] {
            reply.receive(msg, &mut |s| out.push_str(&s)).unwrap();
        }
        assert_eq!(reply.session, id);
        assert_eq!(out, "part 2");
        assert!(dsh_session("session-1&exit").is_err());
        assert!(reply
            .receive(
                json!({"type":"error","message":"not logged in"}),
                &mut |_| panic!()
            )
            .is_err());
    }

    #[test]
    fn streams_only_text_once() {
        let mut reply = Reply::default();
        let mut out = String::new();
        let mut emit = |s: String| out.push_str(&s);
        for event in [
            json!({"type":"stream_event","event":{"delta":{"type":"thinking_delta","thinking":"hidden"}}}),
            json!({"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Hi"}}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"Hi"}]}}),
            json!({"type":"result","subtype":"success","result":"Hi"}),
        ] {
            reply.receive(event, &mut emit).unwrap();
        }
        assert_eq!(out, "Hi");
    }
    #[test]
    fn result_fallback_and_error() {
        let mut reply = Reply::default();
        let mut out = String::new();
        assert!(reply
            .receive(
                json!({"type":"result","subtype":"success","result":"答复"}),
                &mut |s| out.push_str(&s)
            )
            .unwrap());
        assert_eq!(out, "答复");
        assert!(reply
            .receive(
                json!({"type":"result","subtype":"error_during_execution","errors":["未登录"]}),
                &mut |_| panic!()
            )
            .unwrap_err()
            .contains("未登录"));
    }
}
