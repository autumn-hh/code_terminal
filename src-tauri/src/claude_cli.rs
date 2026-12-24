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
    if !matches!(provider, "claude" | "grok" | "dsh") {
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

#[allow(clippy::too_many_arguments)]
pub(super) fn run(
    provider: &str,
    cwd: &str,
    id: &str,
    resume: bool,
    text: &str,
    model: &str,
    effort: &str,
    cancel: &AtomicBool,
    mut emit: impl FnMut(String),
) -> Result<String, String> {
    let valid = match provider {
        "claude" => {
            matches!(model, "" | "sonnet" | "opus" | "haiku")
                && matches!(effort, "" | "low" | "medium" | "high" | "xhigh" | "max")
        }
        "grok" => model.is_empty() && matches!(effort, "" | "low" | "medium" | "high"),
        "dsh" => model.is_empty() && effort.is_empty(),
        _ => false,
    };
    if !valid {
        return Err("无效的 CLI、模型或强度".into());
    }
    if cancel.load(Ordering::Acquire) {
        return Err("已中断".into());
    }
    let mut cmd = command(provider)?;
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
        if provider == "grok" {
            cmd.args(["-p", "--output-format", "streaming-messages-json"]);
        } else {
            cmd.args(["--print", "--verbose", "--output-format", "stream-json"]);
        }
        cmd.args([
            "--include-partial-messages",
            "--permission-mode",
            "dontAsk",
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
    let prompt = text.to_owned();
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
                if reply.receive(msg, &mut emit)? {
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
                return Err(format!(
                    "{provider} 提前退出，请在工作台主机终端检查登录、模型和强度设置。"
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
