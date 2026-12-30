//! Translate Local CLI print sessions into the workbench's turn stream.
use super::{claude_cli, Response, Stream, MAX_BYTES, MAX_SESSIONS};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct Chat {
    provider: String,
    discussion: bool,
    full_discussion: bool,
    native_id: String,
    project: String,
    cwd: String,
    accessed: Instant,
    stream: Stream,
    turns: Vec<Value>,
    partial: String,
    model: String,
    effort: String,
    resume: bool,
    cancel: Arc<AtomicBool>,
}
impl Drop for Chat {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}
impl Chat {
    fn snapshot(&self, id: &str) -> Value {
        let mut turns = self.turns.clone();
        if let Some(turn) = turns
            .last_mut()
            .filter(|_| self.stream.active_turn.is_some())
        {
            turn["items"][1]["text"] = json!(self.partial);
        }
        json!({
            "sessionId":id, "thread":{"id":id,"turns":turns},
            "sandbox":{"type":if self.full_discussion {"dangerFullAccess"} else if self.discussion || self.provider == "dsh" {"readOnly"} else {"dontAsk"}},
            "model":self.model,"effort":self.effort,"cursor":self.stream.cursor,
            "activeTurnId":self.stream.active_turn
        })
    }
    fn event(&mut self, method: &str, params: Value) {
        let msg = json!({"method":method,"params":params});
        let size = msg.to_string().len();
        self.stream.push(msg, size);
    }
}
fn registry() -> &'static Mutex<HashMap<String, Chat>> {
    static SESSIONS: OnceLock<Mutex<HashMap<String, Chat>>> = OnceLock::new();
    SESSIONS.get_or_init(|| {
        thread::spawn(|| loop {
            thread::sleep(Duration::from_secs(30));
            registry()
                .lock()
                .unwrap()
                .retain(|_, chat| !chat.stream.expired(chat.accessed));
        });
        Mutex::default()
    })
}
pub(super) fn close_project(project: &str) {
    registry()
        .lock()
        .unwrap()
        .retain(|_, chat| chat.project != project);
}

// A restored transcript must not be inserted after its history entry was deleted.
static HISTORY: Mutex<()> = Mutex::new(());

pub(super) fn history_directory(path: &std::path::Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else { return false };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 { return false; } // FILE_ATTRIBUTE_REPARSE_POINT
    }
    path.is_absolute() && meta.is_dir()
}

pub(super) fn delete_history(provider: &str, cwd: &str, id: &str) -> Result<(), String> {
    let id = Uuid::parse_str(id).map_err(|_| "CLI 会话 ID 无效")?.to_string();
    let matches = |chat: &Chat| chat.provider == provider && chat.native_id == id
        && (chat.cwd == cwd || super::same_workspace(&chat.cwd, cwd));
    let _history = HISTORY.lock().unwrap();
    let mut all = registry().lock().unwrap();
    if all.values().any(|chat| matches(chat) && chat.stream.active_turn.is_some()) {
        return Err("会话正在运行，请先等待回复完成或停止该会话".into());
    }
    match provider {
        "claude" => super::claude_history::delete(cwd, &id)?,
        "gemini" => super::gemini_history::delete(cwd, &id)?,
        _ => return Err("不支持删除该模型的会话".into()),
    }
    all.retain(|_, chat| !matches(chat));
    Ok(())
}

pub(super) fn request(
    provider: &str,
    project: &str,
    cwd: &str,
    action: &str,
    r: &Value,
    images: Vec<String>,
) -> Response {
    let discussion = r["discussion"] == true;
    if action == "open" && discussion
        && (!matches!(provider, "claude" | "gemini" | "dsh") || !r["threadId"].is_null())
    {
        return Err("讨论需要支持该模式的新会话".into());
    }
    let _history = (action == "open" && !r["threadId"].is_null()).then(|| HISTORY.lock().unwrap());
    let history = if action == "open" && matches!(provider, "claude" | "gemini") && !r["threadId"].is_null() {
        let id = Uuid::parse_str(r["threadId"].as_str().unwrap_or_default()).map_err(|_| "CLI 会话 ID 无效")?.to_string();
        let data = match provider {
            "gemini" => super::gemini_history::restore(cwd, &id)?,
            _ => super::claude_history::restore(cwd, &id)?,
        };
        Some((id, data))
    } else { None };
    let mut all = registry().lock().unwrap();
    if action == "open" {
        if history.is_none() && !r["threadId"].is_null() {
            return Err("CLI 会话已过期，请新建对话或在终端恢复".into());
        }
        if let Some((id, _)) = &history {
            if let Some(chat) = all.get_mut(id) {
                if chat.provider != provider || chat.project != project || chat.cwd != cwd { return Err("会话不属于当前项目".into()); }
                chat.accessed = Instant::now();
                return Ok(chat.snapshot(id));
            }
        }
        if all.len() >= MAX_SESSIONS {
            return Err("CLI 会话已达上限".into());
        }
        let resume = history.is_some();
        let (id, mut data) = history.unwrap_or_else(|| (Uuid::new_v4().to_string(), json!({})));
        let chat = Chat {
            provider: provider.into(),
            discussion,
            full_discussion: discussion && provider == "claude" && r["sandbox"] == "danger-full-access",
            native_id: id.clone(),
            project: project.into(),
            cwd: cwd.into(),
            accessed: Instant::now(),
            stream: Stream::default(),
            turns: data["turns"].as_array_mut().map(std::mem::take).unwrap_or_default(),
            partial: String::new(),
            model: data["model"].as_str().unwrap_or_default().into(),
            effort: String::new(),
            resume,
            cancel: Arc::default(),
        };
        let data = chat.snapshot(&id);
        all.insert(id, chat);
        return Ok(data);
    }
    let id = r["sessionId"].as_str().ok_or("缺少会话 ID")?;
    let chat = all
        .get_mut(id)
        .filter(|c| c.provider == provider && c.project == project && c.cwd == cwd)
        .ok_or("会话已关闭或不属于该项目")?;
    chat.accessed = Instant::now();
    match action {
        "snapshot" => Ok(chat.snapshot(id)),
        "poll" => chat.stream.poll(r["after"].as_u64().unwrap_or_default()),
        "close" => {
            all.remove(id);
            Ok(json!({}))
        }
        "interrupt" => {
            if chat
                .stream
                .active_turn
                .as_deref()
                .is_none_or(|t| r["turnId"] != t)
            {
                return Err("本轮已结束".into());
            }
            chat.cancel.store(true, Ordering::Release);
            Ok(json!({}))
        }
        "send" => {
            if !images.is_empty() && (!chat.discussion || !matches!(provider, "claude" | "gemini")) {
                return Err(format!("{provider} 当前会话不支持图片，请改用支持识图的成员。"));
            }
            if chat.stream.active_turn.is_some() {
                return Err("请等待当前回复完成".into());
            }
            let text = r["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 512 * 1024)
                .ok_or("消息为空或过长")?
                .to_owned();
            let model = r["model"].as_str().unwrap_or_default().to_owned();
            let effort = r["effort"].as_str().unwrap_or_default().to_owned();
            let approval = match (provider, r["approvalMode"].as_str()) {
                ("claude", mode) => claude_approval(chat.discussion, chat.full_discussion, mode)?.to_owned(),
                ("gemini", _) if chat.discussion => "plan".to_owned(),
                ("gemini", Some(mode @ ("default" | "plan" | "auto_edit" | "yolo"))) => mode.to_owned(),
                ("gemini", Some(_)) => return Err("Gemini 权限模式无效".into()),
                _ => "default".to_owned(),
            };
            if !claude_cli::valid_options(provider, &model, &effort) {
                return Err("CLI 模型或强度无效".into());
            }
            if chat.native_id.is_empty() {
                return Err("未获得可恢复的会话编号，请新建对话".into());
            }
            let native = chat.native_id.clone();
            let provider = provider.to_owned();
            chat.model = model.clone();
            chat.effort = effort.clone();
            let turn_id = Uuid::new_v4().to_string();
            let turn = json!({"id":turn_id,"status":"inProgress","items":[{"id":"user","type":"userMessage","content":[{"type":"text","text":text}]},{"id":"reply","type":"agentMessage","text":""}]});
            // Retain recent UI history only. The CLI owns the complete transcript.
            if chat.turns.len() >= 100 {
                chat.turns.remove(0);
            }
            chat.turns.push(turn.clone());
            chat.event("turn/started", json!({"threadId":id,"turn":turn}));
            chat.cancel = Arc::default();
            let cancel = chat.cancel.clone();
            let resume = chat.resume;
            let id = id.to_owned();
            let cwd = cwd.to_owned();
            thread::spawn(move || {
                let result = claude_cli::run(
                    &provider,
                    &cwd,
                    &native,
                    resume,
                    &text,
                    &images,
                    &model,
                    &effort,
                    &approval,
                    &cancel,
                    |delta| {
                        let mut all = registry().lock().unwrap();
                        let Some(chat) = all.get_mut(&id).filter(|c| Arc::ptr_eq(&c.cancel, &cancel)) else { return };
                        if chat.partial.len() + delta.len() > MAX_BYTES {
                            cancel.store(true, Ordering::Release);
                            return;
                        }
                        chat.partial.push_str(&delta);
                        {
                            chat.event("item/agentMessage/delta",json!({"threadId":id,"turnId":turn_id,"itemId":"reply","delta":delta}));
                        }
                    },
                );
                // A failed or interrupted first turn may already have created its CLI session.
                let recorded = provider == "gemini" && !resume && result.is_err()
                    && super::gemini_history::restore(&cwd, &native).is_ok();
                let mut all = registry().lock().unwrap();
                let Some(chat) = all.get_mut(&id).filter(|c| Arc::ptr_eq(&c.cancel, &cancel)) else { return };
                let reply = std::mem::take(&mut chat.partial);
                if let Ok(native) = &result {
                    chat.native_id = native.clone();
                    chat.resume = true;
                } else if recorded || (!reply.is_empty() && provider != "dsh") {
                    chat.resume = true;
                }
                let turn = chat.turns.last_mut().unwrap();
                turn["items"][1]["text"] = Value::String(reply);
                turn["status"] = if cancel.load(Ordering::Acquire) {
                    json!("interrupted")
                } else if let Err(error) = result {
                    turn["error"] = json!({"message":error});
                    json!("failed")
                } else {
                    json!("completed")
                };
                let params = json!({"threadId":id,"turn":turn});
                chat.event("turn/completed", params);
            });
            Ok(json!({"turn":turn}))
        }
        _ => Err("不支持的 CLI 操作".into()),
    }
}

fn claude_approval(discussion: bool, full_discussion: bool, mode: Option<&str>) -> Result<&'static str, String> {
    match (discussion, full_discussion, mode) {
        (true, true, Some("yolo")) => Ok("room_full"),
        (true, false, None | Some("plan")) => Ok("plan"),
        (false, false, Some("yolo")) => Ok("yolo"),
        (false, false, None | Some("default")) => Ok("default"),
        _ => Err("Claude 权限模式与当前会话不符，请重新选择权限".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_access_requires_explicit_selection() {
        assert_eq!(claude_approval(false, false, None).unwrap(), "default");
        assert_eq!(claude_approval(false, false, Some("yolo")).unwrap(), "yolo");
        assert_eq!(claude_approval(true, false, None).unwrap(), "plan");
        assert_eq!(claude_approval(true, true, Some("yolo")).unwrap(), "room_full");
        assert!(claude_approval(true, false, Some("yolo")).is_err());
        assert!(claude_approval(true, true, None).is_err());
        assert!(claude_approval(false, false, Some("room_full")).is_err());
    }
}
