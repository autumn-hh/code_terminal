//! A private stdio app-server per chat. Only the workbench's fixed operations
//! cross the web boundary; the client never supplies JSON-RPC methods or cwd.
use super::codex_sessions::{
    codex_app_server_command, configure_history_process, same_workspace, HistoryProcess,
};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    path::Path,
    process::Stdio,
    sync::{mpsc, Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

#[path = "claude_chat.rs"]
mod claude_chat;
#[path = "claude_history.rs"]
mod claude_history;
#[path = "gemini_history.rs"]
mod gemini_history;
#[path = "room_memory.rs"]
mod room_memory;
const LOCAL_PROVIDERS: [&str; 4] = ["claude", "gemini", "dsh", "grok"];
#[path = "claude_cli.rs"]
mod claude_cli;

type Response = Result<Value, String>;
const MAX_SESSIONS: usize = 12;
const MAX_LINE: u64 = 128 << 20;
const HISTORY_PAGE: usize = 20;
const MAX_EVENTS: usize = 4096;
const MAX_BYTES: usize = 8 << 20;
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const IDLE: Duration = Duration::from_secs(30 * 60);
const COMMAND: &str = "item/commandExecution/requestApproval";
const FILE: &str = "item/fileChange/requestApproval";
const INPUT: &str = "item/tool/requestUserInput";
const MCP: &str = "mcpServer/elicitation/request";

#[derive(Default)]
struct Stream {
    cursor: u64,
    bytes: usize,
    events: VecDeque<(usize, Value)>,
    approvals: HashMap<Value, Value>,
    mcp_errors: HashMap<String, String>,
    active_turn: Option<String>,
    token_usage: Option<Value>,
    last_finished: Option<Instant>,
    disconnect: Option<String>,
}

impl Stream {
    // A background tab can stop polling for longer than IDLE during a turn.
    fn expired(&self, accessed: Instant) -> bool {
        self.disconnect.is_some()
            || (self.active_turn.is_none()
                && self.approvals.is_empty()
                && self.last_finished.map_or(accessed, |at| at.max(accessed)).elapsed() >= IDLE)
    }

    fn push(&mut self, message: Value, size: usize) {
        let params = &message["params"];
        match message["method"].as_str().unwrap_or_default() {
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                if usage["total"]["totalTokens"].is_u64() && usage["last"]["totalTokens"].is_u64() {
                    self.token_usage = Some(usage.clone());
                }
            }
            "turn/started" => self.active_turn = params["turn"]["id"].as_str().map(str::to_owned),
            "turn/completed" => {
                self.active_turn = None;
                self.approvals.clear();
                self.last_finished = Some(Instant::now());
            }
            "serverRequest/resolved" => {
                if self.approvals.remove(&params["requestId"]).is_some() {
                    self.last_finished = Some(Instant::now());
                }
            }
            _ => {}
        }
        self.cursor += 1;
        self.events.push_back((size, message));
        self.bytes += size;
        while self.events.len() > MAX_EVENTS || self.bytes > MAX_BYTES {
            self.bytes -= self.events.pop_front().unwrap().0;
        }
    }

    fn snapshot_into(&self, result: &mut Value) {
        result["cursor"] = json!(self.cursor);
        result["pending"] = json!(self.approvals.values().collect::<Vec<_>>());
        result["activeTurnId"] = json!(self.active_turn);
        if let Some(usage) = &self.token_usage {
            result["tokenUsage"] = usage.clone();
        }
    }

    fn poll(&self, after: u64) -> Response {
        if let Some(reason) = self.disconnect.as_ref().filter(|_| after >= self.cursor) {
            return Err(reason.clone());
        }
        let base = self.cursor - self.events.len() as u64;
        let start = after.clamp(base, self.cursor);
        let events: Vec<_> = self
            .events
            .iter()
            .skip((start - base) as usize)
            .take(256)
            .map(|(_, m)| m)
            .collect();
        Ok(
            json!({"events":events,"cursor":start + events.len() as u64,"gap":after < base || after > self.cursor}),
        )
    }
}

#[derive(Default)]
struct Sessions {
    live: HashMap<String, Arc<Session>>,
    opening: HashSet<String>,
}
fn sessions() -> &'static Mutex<Sessions> {
    static REGISTRY: OnceLock<Mutex<Sessions>> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default)
}

struct Session {
    project: String,
    cwd: String,
    thread_id: OnceLock<String>,
    settings: OnceLock<Value>,
    last_access: Mutex<Instant>,
    stream: Mutex<Stream>,
    pending: Mutex<HashMap<String, mpsc::Sender<Response>>>,
    writer: mpsc::SyncSender<Value>,
    sending: Mutex<()>,
    _process: HistoryProcess,
}

fn read_message(reader: &mut impl BufRead, line: &mut Vec<u8>, limit: u64) -> Response {
    line.clear();
    let size = reader.take(limit + 1).read_until(b'\n', line)
        .map_err(|e| format!("读取 Codex 响应失败：{e}"))?;
    if size as u64 > limit {
        return Err(format!("Codex 单条响应超过 {} MiB，请在终端打开会话", limit >> 20));
    }
    if line.last() != Some(&b'\n') {
        return Err("Codex 服务已断开，请重新打开会话".into());
    }
    serde_json::from_slice(line).map_err(|_| "Codex 响应格式无效".into())
}

impl Session {
    fn spawn(project: &str, cwd: &str) -> Result<Arc<Self>, String> {
        let mut command = codex_app_server_command();
        configure_history_process(&mut command);
        let mut process = HistoryProcess(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("无法启动 Codex 服务：{e}"))?,
        );
        let mut input = process.0.stdin.take().unwrap();
        let mut output = BufReader::new(process.0.stdout.take().unwrap());
        let (writer, queue) = mpsc::sync_channel::<Value>(16);
        let session = Arc::new(Session {
            project: project.into(),
            cwd: cwd.into(),
            thread_id: OnceLock::new(),
            settings: OnceLock::new(),
            last_access: Mutex::new(Instant::now()),
            stream: Mutex::default(),
            pending: Mutex::default(),
            writer,
            sending: Mutex::new(()),
            _process: process,
        });
        // A full pipe must not prevent timeout, close or a different chat from progressing.
        thread::spawn(move || {
            for msg in queue {
                if writeln!(input, "{msg}")
                    .and_then(|_| input.flush())
                    .is_err()
                {
                    break;
                }
            }
        });
        let weak = Arc::downgrade(&session);
        thread::spawn(move || {
            let mut line = Vec::new();
            let reason = loop {
                let msg = match read_message(&mut output, &mut line, MAX_LINE) {
                    Ok(msg) => msg,
                    Err(reason) => break reason,
                };
                let Some(chat) = weak.upgrade() else { return };
                chat.receive(msg, line.len());
                if line.capacity() > MAX_BYTES {
                    line = Vec::new();
                }
            };
            if let Some(chat) = weak.upgrade() {
                chat.stream.lock().unwrap().disconnect = Some(reason.clone());
                for (_, tx) in chat.pending.lock().unwrap().drain() {
                    let _ = tx.send(Err(reason.clone()));
                }
            }
        });
        Ok(session)
    }

    fn receive(&self, mut msg: Value, size: usize) {
        let Some(method) = msg["method"].as_str() else {
            if let Some(id) = msg["id"].as_str() {
                if let Some(tx) = self.pending.lock().unwrap().remove(id) {
                    let result = if msg["error"].is_null() {
                        Ok(msg["result"].take())
                    } else {
                        Err(msg["error"]["message"]
                            .as_str()
                            .unwrap_or("Codex 请求失败")
                            .to_owned())
                    };
                    let _ = tx.send(result);
                }
            }
            return;
        };
        let owned = self
            .thread_id
            .get()
            .is_some_and(|id| msg["params"]["threadId"].as_str() == Some(id));
        let mut stream = self.stream.lock().unwrap();
        if method == "mcpServer/startupStatus/updated" && msg.get("id").is_none() {
            let p = &msg["params"];
            if owned || p["threadId"].is_null() || self.thread_id.get().is_none() {
                if let Some(name) = p["name"].as_str() {
                    stream.mcp_errors.remove(name);
                    if let Some(error) = p["error"].as_str().or_else(|| p["failureReason"].as_str()) {
                        stream.mcp_errors.insert(name.into(), error.chars().take(1500).collect());
                    }
                }
            }
            return;
        }
        if let Some(id) = msg.get("id") {
            if !owned
                || !matches!(method, COMMAND | FILE | INPUT | MCP)
                || stream.approvals.len() >= 32
                || size > 512 * 1024
            {
                let _ = self.write(json!({"id":id,"error":{"code":-32601,"message":"Unsupported workbench request"}}));
                return;
            }
            stream.approvals.insert(id.clone(), msg.clone());
        } else if !owned
            || !(method.starts_with("item/")
                || method.starts_with("turn/")
                || matches!(
                    method,
                    "thread/tokenUsage/updated"
                        | "thread/status/changed"
                        | "serverRequest/resolved"
                        | "error"
                ))
        {
            return;
        }
        stream.push(msg, size);
    }

    fn write(&self, msg: Value) -> Result<(), String> {
        self.writer
            .try_send(msg)
            .map_err(|_| "Codex 服务繁忙或已断开".to_string())
    }

    fn call(&self, method: &str, params: Value) -> Response {
        self.call_until(method, params, Instant::now() + RPC_TIMEOUT)
    }

    fn call_until(&self, method: &str, params: Value, deadline: Instant) -> Response {
        let timeout = deadline
            .checked_duration_since(Instant::now())
            .ok_or("Codex 请求超时")?
            .min(RPC_TIMEOUT);
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if let Some(reason) = &self.stream.lock().unwrap().disconnect {
                return Err(reason.clone());
            }
            if pending.len() >= 8 {
                return Err("Codex 服务繁忙".into());
            }
            pending.insert(id.clone(), tx);
        }
        let result = self
            .write(json!({"id":id,"method":method,"params":params}))
            .and_then(|_| {
                rx.recv_timeout(timeout)
                    .map_err(|err| match err {
                        mpsc::RecvTimeoutError::Timeout => format!("Codex {method} 请求超时，请重试"),
                        mpsc::RecvTimeoutError::Disconnected => format!("Codex {method} 服务已断开"),
                    })?
            });
        self.pending.lock().unwrap().remove(&id);
        result
    }

    fn respond(&self, request: &Value) -> Response {
        let mut stream = self.stream.lock().unwrap();
        let id = &request["id"];
        let pending = stream
            .approvals
            .get(id)
            .ok_or("该请求已失效或不属于当前会话")?;
        let result = validate_response(pending, &request["result"])?;
        self.write(json!({"id":id,"result":result}))?;
        stream.approvals.remove(id);
        Ok(json!({}))
    }
}

fn validate_response(pending: &Value, result: &Value) -> Response {
    if result.to_string().len() > 65536 {
        return Err("回答过长".into());
    }
    match pending["method"].as_str() {
        Some(COMMAND | FILE)
            if matches!(
                result["decision"].as_str(),
                Some("accept" | "acceptForSession" | "decline" | "cancel")
            ) =>
        {
            Ok(json!({"decision":result["decision"]}))
        }
        Some(MCP) => {
            let action = result["action"].as_str().ok_or("缺少授权决定")?;
            let content = match action {
                "decline" | "cancel" => Value::Null,
                "accept" if pending["params"]["mode"] == "url" => Value::Null,
                "accept" if result["content"].is_object() => result["content"].clone(),
                _ => return Err("无效的 MCP 回答".into()),
            };
            Ok(json!({"action":action,"content":content,"_meta":null}))
        }
        Some(INPUT) => {
            let questions = pending["params"]["questions"]
                .as_array()
                .ok_or("问题格式无效")?;
            let mut answers = json!({});
            for question in questions {
                let key = question["id"].as_str().ok_or("问题 ID 无效")?;
                let values = result["answers"][key]["answers"]
                    .as_array()
                    .filter(|a| a.iter().all(Value::is_string))
                    .ok_or("请回答所有问题")?;
                answers[key] = json!({"answers":values});
            }
            Ok(json!({"answers":answers}))
        }
        _ => Err("不支持的审批结果".into()),
    }
}

// Older app-server versions do not replay usage when a thread resumes.
// Only inspect the validated thread's local rollout, never a client-supplied path.
fn rollout_usage(thread: &Value, id: &str) -> Option<Value> {
    let home = std::env::var_os("CODEX_HOME").map(std::path::PathBuf::from)
        .or_else(|| std::env::home_dir().map(|p| p.join(".codex")))?;
    let root = home.join("sessions").canonicalize().ok()?;
    let path = Path::new(thread["path"].as_str()?).canonicalize().ok()?;
    let name = path.file_name()?.to_str()?;
    if !path.starts_with(root) || !name.starts_with("rollout-") || !name.ends_with(&format!("-{id}.jsonl")) {
        return None;
    }
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(2 * 1024 * 1024);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut tail = Vec::new();
    file.take(len - start).read_to_end(&mut tail).ok()?;
    latest_usage(&tail)
}

fn latest_usage(tail: &[u8]) -> Option<Value> {
    tail.rsplit(|b| *b == b'\n').find_map(|line| {
        let line = std::str::from_utf8(line).ok()?;
        if !line.contains("token_count") { return None; }
        let event: Value = serde_json::from_str(line).ok()?;
        let payload = &event["payload"];
        if event["type"] != "event_msg" || payload["type"] != "token_count" { return None; }
        let info = &payload["info"];
        Some(json!({
            "total": {"totalTokens": info["total_token_usage"]["total_tokens"].as_u64()?},
            "last": {"totalTokens": info["last_token_usage"]["total_tokens"].as_u64()?},
            "modelContextWindow": info["model_context_window"].as_u64(),
        }))
    })
}

fn history_page(chat: &Session, id: &str, cursor: Option<&str>) -> Response {
    let page = chat.call("thread/turns/list", json!({
        "threadId": id, "limit": HISTORY_PAGE, "sortDirection": "desc",
        "itemsView": "full", "cursor": cursor
    }))?;
    chronological_page(page)
}

fn chronological_page(mut page: Value) -> Response {
    let mut turns = page["data"].take();
    turns.as_array_mut().ok_or("Codex 历史分页格式无效")?.reverse();
    let mut result = json!({"historyCursor":page["nextCursor"]});
    result["turns"] = turns;
    Ok(result)
}

fn recent_history(chat: &Session, id: &str, result: &mut Value) -> Result<(), String> {
    match history_page(chat, id, None) {
        Ok(mut page) => {
            result["thread"]["id"] = json!(id);
            result["thread"]["turns"] = page["turns"].take();
            result["historyCursor"] = page["historyCursor"].take();
        }
        // Legacy servers without turn pagination still support full snapshots.
        Err(err) if err.to_ascii_lowercase().contains("method not found")
            || err.contains("unknown variant `thread/turns/list`") => {
            let mut read = chat.call("thread/read", json!({"threadId":id,"includeTurns":true}))?;
            result["thread"] = read["thread"].take();
        }
        Err(err) => return Err(err),
    }
    Ok(())
}

fn validate_thread(thread: &Value, cwd: &str, expected: Option<&str>) -> Result<String, String> {
    let id = thread["id"]
        .as_str()
        .filter(|v| Uuid::parse_str(v).is_ok())
        .ok_or("会话 ID 无效")?;
    if expected.is_some_and(|e| e != id)
        || !thread["cwd"]
            .as_str()
            .is_some_and(|path| same_workspace(cwd, path))
        || !thread["parentThreadId"].is_null()
        || !thread["agentRole"].is_null()
    {
        return Err("会话不属于当前工作区".into());
    }
    if thread["status"]["type"] == "active"
        || thread["turns"]
            .as_array()
            .is_some_and(|turns| turns.iter().any(|t| t["status"] == "inProgress"))
    {
        return Err("会话正在运行，请在原会话完成后再打开".into());
    }
    Ok(id.to_owned())
}

fn model(request: &Value) -> Result<Option<&str>, String> {
    if request["model"].is_null() {
        return Ok(None);
    }
    request["model"]
        .as_str()
        .filter(|m| !m.trim().is_empty() && m.len() <= 256 && !m.contains(char::is_control))
        .map(Some)
        .ok_or_else(|| "模型名无效".into())
}

fn permission_params(mode: &str) -> Response {
    match mode {
        "inherit" => Ok(json!({})),
        "read-only" | "workspace-write" => Ok(json!({"sandbox":mode,"approvalPolicy":"on-request"})),
        "danger-full-access" => Ok(json!({"sandbox":mode,"approvalPolicy":"never"})),
        _ => Err("不支持的工作区权限".into()),
    }
}

fn connected_session(project: &str, cwd: &str) -> Result<Arc<Session>, String> {
    let chat = Session::spawn(project, cwd)?;
    chat.call("initialize", json!({
        "clientInfo": {
            "name":"code_terminal", "title":"Code Terminal", "version":env!("CARGO_PKG_VERSION")
        }
    }))?;
    chat.write(json!({"method":"initialized","params":{}}))?;
    Ok(chat)
}

fn delete_thread(cwd: &str, id: &str, mut rpc: impl FnMut(&str, Value) -> Response) -> Response {
    let read = rpc("thread/read", json!({"threadId":id,"includeTurns":false}))?;
    validate_thread(&read["thread"], cwd, Some(id))?;
    rpc("thread/delete", json!({"threadId":id})).map_err(|error| {
        if error.contains("already has an active writer") {
            "此会话仍被占用。请在其他工作台窗口（包括托盘和旧版本）中切换到新会话，或退出正在使用它的 Codex 终端后重试。".to_owned()
        } else {
            error
        }
    })
}

fn lock_idle(chat: &Session) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    let guard = chat.sending.try_lock().map_err(|_| "会话正在发送消息")?;
    let stream = chat.stream.lock().unwrap();
    if stream.active_turn.is_some() || !stream.approvals.is_empty() {
        return Err("会话正在运行或等待确认，请先结束当前任务".into());
    }
    Ok(guard)
}

fn delete_history(project: &str, cwd: &str, request: &Value) -> Response {
    let id = request["threadId"].as_str().and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("历史会话 ID 无效")?.to_string();
    if request["confirmed"] != true { return Err("请先确认永久删除会话".into()); }
    match request["provider"].as_str() {
        Some(provider @ ("claude" | "gemini")) => {
            claude_chat::delete_history(provider, cwd, &id)?;
            return Ok(json!({}));
        }
        Some("codex") => (),
        _ => return Err("不支持删除该模型的会话".into()),
    }
    // Reserve the ID as for resume, without blocking unrelated projects during RPC.
    let live = {
        let mut registry = sessions().lock().unwrap();
        if !registry.opening.insert(id.clone()) { return Err("会话正在打开或删除，请稍后再试".into()); }
        registry.live.values().find(|s| s.thread_id.get() == Some(&id)).cloned()
    };
    let result = (|| {
        let _sending = live.as_deref().map(lock_idle).transpose()?;
        // An idle thread still holds its writer. Delete through its owning app-server.
        let chat = match &live {
            Some(owner) if owner.stream.lock().unwrap().disconnect.is_none() => Arc::clone(owner),
            _ => connected_session(project, cwd)?,
        };
        let response = delete_thread(cwd, &id, |method, params| chat.call(method, params))?;
        sessions().lock().unwrap().live.retain(|_, s| s.thread_id.get() != Some(&id));
        Ok(response)
    })();
    sessions().lock().unwrap().opening.remove(&id);
    result
}

fn open(project: &str, cwd: &str, request: &Value) -> Response {
    let resume = if request["threadId"].is_null() {
        None
    } else {
        Some(
            request["threadId"]
                .as_str()
                .filter(|s| Uuid::parse_str(s).is_ok())
                .ok_or("历史会话 ID 无效")?,
        )
    };
    let mode = request["sandbox"].as_str().unwrap_or("workspace-write");
    let mut params = permission_params(mode)?;
    if request["discussion"] == true {
        if resume.is_some() || mode != "read-only" {
            return Err("讨论只能新建只读会话".into());
        }
        params["ephemeral"] = json!(true);
        params["approvalPolicy"] = json!("never");
    }
    params["cwd"] = json!(cwd);
    params["model"] = json!(model(request)?);
    let session_id = Uuid::new_v4().to_string();
    let reservation = resume.unwrap_or(&session_id).to_owned();
    {
        let mut registry = sessions().lock().unwrap();
        if registry.live.len() + registry.opening.len() >= MAX_SESSIONS {
            return Err("对话已达上限，请先关闭其他会话".into());
        }
        if resume.is_some_and(|id| {
            registry
                .live
                .values()
                .any(|s| s.thread_id.get().is_some_and(|v| v == id))
        }) || !registry.opening.insert(reservation.clone())
        {
            return Err("该会话已打开，请先关闭原对话".into());
        }
    }
    // Process creation and JSON-RPC may block. Reserve the thread but never
    // hold the registry lock while waiting on either of them.
    let result = (|| -> Result<_, String> {
        let chat = connected_session(project, cwd)?;
        if request["discussion"] == true {
            // Only the workbench may write a reviewed decision to project memory.
            params["config"] = room_memory::discussion_config(&chat)?;
        }
        let mut response = if let Some(id) = resume {
            let read = chat.call("thread/read", json!({"threadId":id,"includeTurns":false}))?;
            validate_thread(&read["thread"], cwd, Some(id))?;
            params["threadId"] = json!(id);
            params["excludeTurns"] = json!(true);
            let mut resumed = chat.call("thread/resume", params)?;
            // Older servers ignore excludeTurns and already return all turns.
            if !resumed["thread"]["turns"].as_array().is_some_and(|t| !t.is_empty()) {
                validate_thread(&resumed["thread"], cwd, Some(id))?;
                recent_history(&chat, id, &mut resumed)?;
            }
            resumed
        } else {
            chat.call("thread/start", params)?
        };
        let id = validate_thread(&response["thread"], cwd, resume)?;
        let _ = chat.thread_id.set(id.clone());
        if resume.is_some() && response["tokenUsage"].is_null() {
            if let Some(usage) = rollout_usage(&response["thread"], &id) {
                response["tokenUsage"] = usage;
            }
        }
        if response["tokenUsage"].is_object() {
            chat.stream.lock().unwrap().token_usage.get_or_insert_with(|| response["tokenUsage"].clone());
        }
        let _ = chat
            .settings
            .set(json!({"model":response["model"],"sandbox":response["sandbox"],
                "permissionMode":mode,"approvalPolicy":response["approvalPolicy"]}));
        response["permissionMode"] = json!(mode);
        response["sessionId"] = json!(session_id);
        Ok((chat, response))
    })();
    let (chat, response) = {
        let mut registry = sessions().lock().unwrap();
        registry.opening.remove(&reservation);
        let (chat, response) = result?;
        registry.live.insert(session_id.clone(), Arc::clone(&chat));
        (chat, response)
    };
    {
        // No strong reference to the process survives close. Dead clients expire
        // even if no further requests arrive at the workbench.
        let key = session_id;
        let weak = Arc::downgrade(&chat);
        thread::spawn(move || loop {
            thread::sleep(Duration::from_secs(30));
            let Some(chat) = weak.upgrade() else { break };
            let accessed = *chat.last_access.lock().unwrap();
            if chat.stream.lock().unwrap().expired(accessed) {
                sessions().lock().unwrap().live.remove(&key);
                break;
            }
        });
    }
    Ok(response)
}

pub(crate) fn close_project(project_id: &str) {
    claude_chat::close_project(project_id);
    let mut registry = sessions().lock().unwrap();
    let ids: Vec<_> = registry
        .live
        .iter()
        .filter(|(_, s)| s.project == project_id)
        .map(|(id, _)| id.clone())
        .collect();
    let removed: Vec<_> = ids
        .iter()
        .filter_map(|id| registry.live.remove(id))
        .collect();
    drop(registry);
    drop(removed);
}

// Only accept files produced by save_attachment. Never let a model request arbitrary local files.
fn room_images(uploads: &Path, request: &Value) -> Result<Vec<String>, String> {
    let Some(images) = request.get("images") else { return Ok(Vec::new()) };
    let paths = images.as_array().ok_or("无效的图片列表")?;
    if paths.is_empty() { return Ok(Vec::new()); }
    if request["action"] != "send" || request["discussion"] != true || paths.len() > 10 {
        return Err("聊天室每条消息最多发送 10 张图片".into());
    }
    let invalid = "请重新上传图片，文件已失效或不在上传目录内";
    let root = uploads.canonicalize().map_err(|_| invalid)?;
    let mut remaining = super::attachments::MAX_ATTACHMENT_BYTES as u64;
    let mut result = Vec::new();
    for path in paths {
        let path = path.as_str().ok_or(invalid)?;
        let file = super::attachments::local_image_path(uploads, path).map_err(|_| invalid)?;
        let dir = file.parent().ok_or(invalid)?;
        if dir.parent() != Some(root.as_path())
            || !dir.file_name().and_then(|s| s.to_str()).is_some_and(|s| Uuid::parse_str(s).is_ok())
            || !file.file_name().is_some_and(|s| s.to_string_lossy().starts_with("file-")) {
            return Err(invalid.into());
        }
        remaining = remaining.checked_sub(file.metadata().map_err(|_| invalid)?.len())
            .ok_or("图片合计不能超过 25 MB")?;
        let url = super::attachments::read_image(&file)?;
        // Avoid echoing large data URLs through the Codex app-server event stream.
        if request["provider"] == "codex" || request["provider"].is_null() {
            let native = file.to_str().ok_or(invalid)?;
            result.push(native.strip_prefix(r"\\?\").unwrap_or(native).to_owned());
        } else {
            result.push(url);
        }
    }
    Ok(result)
}

fn enabled_skills(response: &Value, cwd: &str) -> Result<Vec<Value>, String> {
    let entry = response["data"].as_array().and_then(|rows| rows.iter().find(|row| {
        row["cwd"].as_str().is_some_and(|path| same_workspace(cwd, path))
    })).ok_or("未返回当前项目的技能列表")?;
    let skills = entry["skills"].as_array().ok_or("技能列表格式异常")?;
    Ok(skills.iter().filter(|s| s["enabled"] == true && s["name"].is_string() && s["path"].is_string())
        .map(|s| json!({"name":s["name"],"path":s["path"],"scope":s["scope"],
            "description":s["shortDescription"].as_str().unwrap_or_else(|| s["description"].as_str().unwrap_or_default())}))
        .collect())
}

fn list_skills(chat: &Session, cwd: &str, force_reload: bool) -> Result<Vec<Value>, String> {
    let params = json!({"cwds":[cwd], "forceReload":force_reload});
    enabled_skills(&chat.call("skills/list", params)?, cwd)
}

fn add_skills(input: &mut Vec<Value>, selected: &[Value], available: &[Value]) -> Result<(), String> {
    for item in selected {
        let skill = available.iter().find(|s| s["path"] == item["path"] && s["name"] == item["name"])
            .ok_or("技能已停用或不可用，请重新选择")?;
        input.push(json!({"type":"skill", "name":skill["name"], "path":skill["path"]}));
    }
    Ok(())
}

fn codex_input(text: &str, images: Vec<String>) -> Vec<Value> {
    let mut input = vec![json!({"type":"text", "text":text, "text_elements":[]})];
    input.extend(images.into_iter().map(|path| json!({"type":"localImage", "path":path})));
    input
}

fn mcp_catalog(config: &Value) -> Value {
    let rows = config["config"]["mcp_servers"].as_object().into_iter().flatten()
        .map(|(name, server)| json!({
            "name":name, "state":if server["enabled"] == false { "disabled" } else { "configured" }
        })).collect();
    Value::Array(rows)
}

pub(crate) fn chat_request(project_id: &str, cwd: &Path, uploads: &Path, request: Value) -> Response {
    if request["action"] == "chatImage" {
        let path = request["path"].as_str().ok_or("缺少图片路径")?;
        return super::attachments::chat_image(cwd, uploads, path).map(Value::String);
    }
    let images = room_images(uploads, &request)?;
    let cwd = cwd.to_str().ok_or("项目路径无效")?;
    let action = request["action"].as_str().ok_or("缺少对话操作")?;
    if action == "deleteHistory" { return delete_history(project_id, cwd, &request); }
    if matches!(action, "roomMemory" | "saveRoomMemory") {
        return room_memory::request(project_id, cwd, request);
    }
    if action == "claudeHistory" { return Ok(claude_history::list(cwd)); }
    if action == "claudeModels" { return claude_history::models(cwd); }
    if action == "geminiHistory" { return Ok(gemini_history::list(cwd)); }
    if action == "geminiModels" { return Ok(gemini_history::models(cwd)); }
    if action == "providers" {
        return Ok(json!(std::iter::once("codex").chain(LOCAL_PROVIDERS)
            .filter(|name| claude_cli::available(name))
            .collect::<Vec<_>>()));
    }
    match request.get("provider").and_then(Value::as_str) {
        Some(provider) if LOCAL_PROVIDERS.contains(&provider) => {
            return claude_chat::request(provider, project_id, cwd, action, &request, images)
        }
        Some("codex") | None => (),
        _ => return Err("未知的 CLI".into()),
    }
    if action == "modelCatalog" {
        // No thread/start, history entry or persistent session for menu prefetch.
        static PREFETCH: Mutex<()> = Mutex::new(());
        let _guard = PREFETCH.try_lock().map_err(|_| "模型列表正在加载")?;
        return connected_session(project_id, cwd)?.call("model/list", json!({"limit":100}));
    }
    if action == "mcpCatalog" {
        let config = connected_session(project_id, cwd)?.call("config/read", json!({"cwd":cwd}))?;
        return Ok(mcp_catalog(&config));
    }
    if action == "skills" && request["sessionId"].is_null() {
        // Read workspace skills without starting a thread or creating a history entry.
        static PREFETCH: Mutex<()> = Mutex::new(());
        let _guard = PREFETCH.try_lock().map_err(|_| "技能列表正在加载")?;
        let chat = connected_session(project_id, cwd)?;
        return list_skills(&chat, cwd, request["forceReload"] == true).map(Value::Array);
    }
    if action == "open" {
        return open(project_id, cwd, &request);
    }
    let key = request["sessionId"].as_str().ok_or("缺少会话 ID")?;
    let chat = sessions()
        .lock()
        .unwrap()
        .live
        .get(key)
        .cloned()
        .filter(|s| s.project == project_id && s.cwd == cwd)
        .ok_or("会话已关闭或不属于该项目，请重新打开")?;
    *chat.last_access.lock().unwrap() = Instant::now();
    let id = chat.thread_id.get().ok_or("会话未就绪")?;
    match action {
        "history" => {
            let cursor = request["cursor"].as_str().filter(|s| !s.is_empty())
                .ok_or("缺少历史分页游标")?;
            history_page(&chat, id, Some(cursor))
        }
        "snapshot" => {
            let mut result = chat.settings.get().cloned().unwrap_or_else(|| json!({}));
            {
                let stream = chat.stream.lock().unwrap();
                if let Some(reason) = &stream.disconnect {
                    return Err(reason.clone());
                }
                stream.snapshot_into(&mut result);
            }
            recent_history(&chat, id, &mut result)?;
            result["sessionId"] = json!(key);
            Ok(result)
        }
        "poll" => chat
            .stream
            .lock()
            .unwrap()
            .poll(request["after"].as_u64().unwrap_or_default()),
        "mcpStatus" => {
            let mut rows = Vec::new();
            let mut cursor = Value::Null;
            loop {
                let page = chat.call("mcpServerStatus/list", json!({"threadId":id,"limit":100,"cursor":cursor,"detail":"toolsAndAuthOnly"}))?;
                for server in page["data"].as_array().ok_or("MCP 状态格式异常")? {
                    rows.push(json!({"name":server["name"],"state":server["runtimeStatus"],
                        "error":server["toolsError"],"count":server["tools"].as_object().map(|t| t.len())}));
                }
                let next = &page["nextCursor"];
                if next.is_null() { break; }
                if next == &cursor || rows.len() > 10000 { return Err("MCP 分页异常".into()); }
                cursor = next.clone();
            }
            let stream = chat.stream.lock().unwrap();
            for (name, error) in &stream.mcp_errors {
                if let Some(row) = rows.iter_mut().find(|row| row["name"] == name.as_str()) {
                    if row["state"] != "connected" && row["error"].is_null() {
                        row["error"] = json!(error);
                    }
                } else {
                    rows.push(json!({"name":name,"state":"failed","error":error}));
                }
            }
            Ok(json!(rows))
        }
        "mcpReload" => {
            let _guard = chat.sending.try_lock().map_err(|_| "消息发送中")?;
            if chat.stream.lock().unwrap().active_turn.is_some() { return Err("请等待回复完成".into()); }
            chat.call("config/mcpServer/reload", Value::Null)
        }
        "skills" => list_skills(&chat, cwd, request["forceReload"] == true).map(Value::Array),
        "models" => chat.call("model/list", json!({"limit":100})),
        "send" | "steer" => {
            let _guard = chat.sending.try_lock().map_err(|_| "消息发送中")?;
            // A delete may have finished after this request cloned the session.
            if !sessions().lock().unwrap().live.contains_key(key) {
                return Err("会话已关闭或删除".into());
            }
            let text = request["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 512 * 1024)
                .ok_or("消息为空或超过 512 KiB")?;
            let active = chat.stream.lock().unwrap().active_turn.clone();
            let mut input = codex_input(text, images);
            if let Some(selected) = request["skills"].as_array().filter(|s| !s.is_empty()) {
                add_skills(&mut input, selected, &list_skills(&chat, cwd, false)?)?;
            }
            if action == "steer" {
                let turn = request["turnId"].as_str()
                    .filter(|turn| Some(*turn) == active.as_deref())
                    .ok_or("当前任务已结束或切换，请确认后重新发送")?;
                return chat.call("turn/steer", json!({
                    "threadId":id, "expectedTurnId":turn,
                    "input":input
                }));
            }
            if active.is_some() {
                return Err("请等待当前回复完成".into());
            }
            let effort = request.get("effort").filter(|v| !v.is_null());
            if effort.is_some_and(|v| {
                !v.as_str().is_some_and(|s| {
                    !s.is_empty()
                        && s.len() <= 32
                        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            }) {
                return Err("推理强度无效".into());
            }
            chat.call(
                "turn/start",
                json!({
                    "threadId": id,
                    "effort":effort,
                    "input": input,
                    "model": model(&request)?
                }),
            )
        }
        "interrupt" => {
            let turn = request["turnId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("缺少轮次 ID")?;
            chat.call("turn/interrupt", json!({"threadId":id,"turnId":turn}))
        }
        "respond" => chat.respond(&request),
        "releaseIdle" => {
            // A peer can ask this window to release its writer, never to delete data.
            if request["threadId"].as_str() != Some(id.as_str()) {
                return Err("会话已切换".into());
            }
            let _guard = lock_idle(&chat)?;
            let mut registry = sessions().lock().unwrap();
            if registry.opening.contains(id) || !registry.live.get(key).is_some_and(|s| Arc::ptr_eq(s, &chat)) {
                return Err("会话正在切换或删除".into());
            }
            registry.live.remove(key);
            Ok(json!({}))
        }
        "close" => {
            sessions().lock().unwrap().live.remove(key);
            Ok(json!({}))
        }
        _ => Err("不支持的对话操作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_is_chronological_and_retains_the_opaque_cursor() {
        let page = chronological_page(json!({"data":[{"id":2},{"id":1}],"nextCursor":"older"})).unwrap();
        assert_eq!(page, json!({"turns":[{"id":1},{"id":2}],"historyCursor":"older"}));
        assert!(chronological_page(json!({})).is_err());
    }

    #[test]
    fn rpc_reader_distinguishes_limit_eof_and_malformed_messages() {
        let mut buf = Vec::new();
        let mut read = |mut bytes: &[u8]| read_message(&mut bytes, &mut buf, 3);
        assert_eq!(read(b"{}\n").unwrap(), json!({}));
        assert!(read(b"[1]\n").unwrap_err().contains("超过"));
        assert!(read(b"{").unwrap_err().contains("断开"));
        assert!(read(b"!\n").unwrap_err().contains("格式"));
    }

    #[test]
    fn deletion_explains_writer_conflicts_and_preserves_other_errors() {
        let id = Uuid::new_v4().to_string();
        let fail = |message: &str| delete_thread(".", &id, |method, _| match method {
            "thread/read" => Ok(json!({"thread":{"id":id,"cwd":"."}})),
            "thread/delete" => Err(message.to_owned()),
            _ => panic!("unexpected method {method}"),
        }).unwrap_err();
        assert!(fail(&format!("thread {id} already has an active writer")).contains("仍被占用"));
        assert_eq!(fail("permission denied"), "permission denied");
    }

    #[test]
    fn delete_requires_confirmed_matching_idle_root_thread() {
        let id = Uuid::new_v4().to_string();
        assert!(delete_history("project", ".", &json!({"threadId":id,"provider":"codex"})).is_err());
        assert!(delete_history("project", ".", &json!({"threadId":"../other","provider":"codex","confirmed":true})).is_err());
        for (thread, allowed) in [
            (json!({"id":id,"cwd":"."}), true),
            (json!({"id":id,"cwd":".."}), false),
            (json!({"id":id,"cwd":".","status":{"type":"active"}}), false),
            (json!({"id":id,"cwd":".","parentThreadId":"parent"}), false),
            (json!({"id":Uuid::new_v4().to_string(),"cwd":"."}), false),
        ] {
            let mut deleted = false;
            let result = delete_thread(".", &id, |method, params| {
                assert_eq!(params["threadId"], id);
                if method == "thread/read" { return Ok(json!({"thread":thread})); }
                assert_eq!(method, "thread/delete");
                deleted = true;
                Ok(json!({}))
            });
            assert_eq!(deleted, allowed);
            assert_eq!(result.is_ok(), allowed);
        }
    }

    #[test]
    fn skill_selection_requires_enabled_workspace_entry() {
        let skill = json!({"name":"test", "path":"test/SKILL.md", "enabled":true});
        let rows = enabled_skills(&json!({"data":[{"cwd":".","skills":[skill,
            {"name":"off","path":"off/SKILL.md","enabled":false}]}]}), ".").unwrap();
        assert_eq!(rows.len(), 1);
        let mut parts = codex_input("question", vec![]);
        add_skills(&mut parts, &[skill], &rows).unwrap();
        assert_eq!(parts[1], json!({"type":"skill","path":"test/SKILL.md","name":"test"}));
        assert!(add_skills(&mut parts, &[json!({"name":"test","path":"other"})], &rows).is_err());
        assert!(enabled_skills(&json!({"data":[{"cwd":"..","skills":[]}]}), ".").is_err());
    }

    #[test]
    fn room_images_require_uploaded_files_and_use_native_parts() {
        use super::super::attachments::save_attachment;
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let uploads = root.join("uploads");
        let bytes = [137,80,78,71,13,10,26,10];
        let file = save_attachment(&uploads, "shot.png", &bytes).unwrap();
        let mut req = json!({"action":"send", "discussion":true, "provider":"codex", "images":[file]});
        let input = codex_input("question", room_images(&uploads, &req).unwrap());
        assert_eq!(input[0]["text"], "question");
        assert_eq!(input[1], json!({"type":"localImage", "path":file}));
        req["provider"] = json!("claude");
        assert!(room_images(&uploads, &req).unwrap()[0].starts_with("data:image/png;base64,"));
        req["images"] = json!(vec![&file; 11]);
        assert!(room_images(&uploads, &req).is_err());
        req["images"] = json!([save_attachment(&root, "outside.png", &bytes).unwrap()]);
        assert!(room_images(&uploads, &req).is_err());
        req["images"] = json!([save_attachment(&uploads, "fake.png", b"text").unwrap()]);
        assert!(room_images(&uploads, &req).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rollout_uses_last_valid_count_and_ignores_partial_lines() {
        let tail = br#"truncated
{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":45},"last_token_usage":{"total_tokens":30}}}}
{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":80},"last_token_usage":{"total_tokens":20},"model_context_window":100}}}
{"type":"event_msg","payload":{"type":"token_count","info":null}}
{"type":"token_count"#;
        assert_eq!(latest_usage(tail), Some(json!({"total":{"totalTokens":80},"last":{"totalTokens":20},"modelContextWindow":100})));
        assert!(latest_usage(b"unrelated").is_none());
    }

    #[test]
    fn idle_expiry_waits_for_background_turns_and_approvals() {
        let old = Instant::now() - IDLE;
        let mut stream = Stream::default();
        assert!(stream.expired(old));
        stream.push(json!({"method":"turn/started","params":{"turn":{"id":"t"}}}), 1);
        assert!(!stream.expired(old));
        stream.disconnect = Some("closed".into());
        assert!(stream.expired(Instant::now()));
        stream.disconnect = None;
        stream.push(json!({"method":"turn/completed"}), 1);
        assert!(!stream.expired(old));
        stream.last_finished = Some(old);
        assert!(stream.expired(old));
        assert!(!stream.expired(Instant::now()));
        stream.approvals.insert(json!(1), json!({}));
        assert!(!stream.expired(old));
        stream.push(json!({"method":"serverRequest/resolved","params":{"requestId":1}}), 1);
        assert!(stream.approvals.is_empty());
        assert!(!stream.expired(old));
    }

    #[test]
    fn snapshot_retains_latest_usage_after_replay_gap() {
        let mut stream = Stream::default();
        let mut snapshot = json!({});
        stream.snapshot_into(&mut snapshot);
        assert!(snapshot.get("tokenUsage").is_none());
        for total in [100, 230] {
            let usage = json!({"total":{"totalTokens":total},"last":{"totalTokens":42},"modelContextWindow":475000});
            stream.push(json!({"method":"thread/tokenUsage/updated","params":{"tokenUsage":usage}}), 100);
        }
        stream.push(json!({"method":"thread/tokenUsage/updated","params":{}}), 1);
        stream.push(json!({"method":"turn/completed"}), MAX_BYTES);
        assert_eq!(stream.poll(0).unwrap()["gap"], true);
        stream.snapshot_into(&mut snapshot);
        assert_eq!(snapshot["cursor"], 4);
        assert_eq!(snapshot["tokenUsage"]["total"]["totalTokens"], 230);
        assert_eq!(snapshot["tokenUsage"]["last"]["totalTokens"], 42);
        assert_eq!(snapshot["tokenUsage"]["modelContextWindow"], 475000);
    }

    #[test]
    fn bounds_replay_and_reports_gaps() {
        let mut stream = Stream::default();
        stream.push(
            json!({"method":"turn/started","params":{"turn":{"id":"t"}}}),
            MAX_BYTES,
        );
        assert_eq!(stream.active_turn.as_deref(), Some("t"));
        stream.push(json!({"method":"turn/completed"}), 25);
        assert!(stream.active_turn.is_none());
        let batch = stream.poll(0).unwrap();
        assert_eq!(batch["gap"], true);
        assert_eq!(batch["cursor"], 2);
        assert_eq!(batch["events"][0]["method"], "turn/completed");
        assert_eq!(stream.poll(2).unwrap()["events"], json!([]));
        for n in 0..MAX_EVENTS + 1 {
            stream.push(json!({"n":n}), 32);
        }
        assert_eq!(stream.events.len(), MAX_EVENTS);
        let page = stream.poll(3).unwrap();
        assert_eq!(page["cursor"], 259);
        assert_eq!(stream.poll(259).unwrap()["events"][0]["n"], 257);
    }

    #[test]
    fn resume_checks_identity_directory_and_running_turns() {
        let id = Uuid::new_v4().to_string();
        let mut value = json!({"id":id,"cwd":".","turns":[]});
        assert!(validate_thread(&value, ".", Some(&id)).is_ok());
        assert!(validate_thread(&value, "..", Some(&id)).is_err());
        assert!(validate_thread(&value, ".", Some("other")).is_err());
        value["turns"] = json!([{"status":"inProgress"}]);
        assert!(validate_thread(&value, ".", Some(&id)).is_err());
        assert!(permission_params("unknown").is_err());
        assert_eq!(permission_params("inherit").unwrap(), json!({}));
        assert_eq!(permission_params("danger-full-access").unwrap(), json!({"sandbox":"danger-full-access","approvalPolicy":"never"}));
        assert_eq!(permission_params("read-only").unwrap()["approvalPolicy"], "on-request");
        let pending = json!({"method":MCP,"params":{"mode":"form"}});
        assert!(validate_response(&pending,&json!({"action":"accept"})).is_err());
        assert!(validate_response(&pending,&json!({"action":"accept","content":{}})).is_ok());
    }

    #[test]
    fn responses_are_limited_to_the_requested_kind_and_fields() {
        let command = json!({"method":COMMAND});
        assert!(validate_response(
            &command,
            &json!({"decision":{"acceptWithExecpolicyAmendment":{}}})
        )
        .is_err());
        assert_eq!(
            validate_response(&command, &json!({"decision":"decline","extra":true})).unwrap(),
            json!({"decision":"decline"})
        );
        let question = json!({"method":INPUT,"params":{"questions":[{"id":"choice"}]}});
        assert!(validate_response(&question, &json!({"decision":"accept"})).is_err());
        let answer = json!({"answers":{"choice":{"answers":["first"]}}});
        assert_eq!(validate_response(&question, &answer).unwrap(), answer);
    }

    #[test]
    #[ignore = "requires a locally installed Codex CLI"]
    fn real_model_catalog_without_thread() {
        let cwd = std::env::current_dir().unwrap();
        let catalog = chat_request("catalog-test", &cwd, &cwd, json!({"action":"modelCatalog"})).unwrap();
        assert!(!catalog["data"].as_array().unwrap().is_empty());
        assert!(!sessions().lock().unwrap().live.values().any(|s| s.project == "catalog-test"));
    }

    #[test]
    fn mcp_catalog_only_exposes_names_and_configuration_state() {
        let rows = mcp_catalog(&json!({"config":{"mcp_servers":{
            "a":{"env":{"hidden":"private"}}, "b":{"enabled":false,"args":["private"]}
        }}}));
        assert_eq!(rows, json!([{"name":"a","state":"configured"},{"name":"b","state":"disabled"}]));
    }

    #[test]
    #[ignore = "requires a locally installed Codex CLI"]
    fn real_skills_catalog_without_thread() {
        let cwd = std::env::current_dir().unwrap();
        assert!(chat_request("skills-test", &cwd, &cwd, json!({"action":"mcpCatalog"})).unwrap().is_array());
        let catalog = chat_request("skills-test", &cwd, &cwd, json!({
            "action":"skills", "forceReload":true
        })).unwrap();
        assert!(catalog.is_array());
        assert!(!sessions().lock().unwrap().live.values().any(|s| s.project == "skills-test"));
    }

    #[test]
    #[ignore = "requires a locally installed Codex CLI"]
    fn real_codex_ephemeral_handshake() {
        let cwd = std::env::current_dir().unwrap();
        let cwd = cwd.to_str().unwrap();
        let chat = Session::spawn("smoke", cwd).unwrap();
        chat.call(
            "initialize",
            json!({
                "clientInfo":{"name":"code_terminal","title":"Code Terminal","version":"0.1.0"}
            }),
        )
        .unwrap();
        chat.write(json!({"method":"initialized","params":{}}))
            .unwrap();
        let response = chat
            .call(
                "thread/start",
                json!({
                    "cwd":cwd,"sandbox":"read-only","approvalPolicy":"on-request","ephemeral":true
                }),
            )
            .unwrap();
        let id = validate_thread(&response["thread"], cwd, None).unwrap();
        chat.thread_id.set(id.clone()).unwrap();
        let sid = Uuid::new_v4().to_string();
        sessions()
            .lock()
            .unwrap()
            .live
            .insert(sid.clone(), chat.clone());
        let call = |project: &str, action: &str| {
            chat_request(
                project,
                Path::new(cwd),
                Path::new(cwd),
                json!({"sessionId":sid,"action":action}),
            )
        };
        assert!(call("wrong", "poll").is_err());
        assert!(call("smoke", "turn/start").is_err());
        assert!(call("smoke", "models").unwrap()["data"].is_array());
        assert!(call("smoke", "mcpStatus").unwrap().is_array());
        call("smoke", "mcpReload").unwrap();
        chat.receive(
            json!({"method":"turn/started","params":{"threadId":"other"}}),
            50,
        );
        chat.receive(
            json!({"method":"turn/started","params":{"threadId":id,"turn":{"id":"t"}}}),
            100,
        );
        assert_eq!(
            call("smoke", "poll").unwrap()["events"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let release = |thread: &str| chat_request("smoke", Path::new(cwd), Path::new(cwd),
            json!({"sessionId":sid,"action":"releaseIdle","threadId":thread}));
        assert!(release(&id).is_err());
        chat.stream.lock().unwrap().active_turn = None;
        assert!(release("wrong").is_err());
        chat.stream.lock().unwrap().approvals.insert(json!(1), json!({}));
        assert!(release(&id).is_err());
        chat.stream.lock().unwrap().approvals.clear();
        let sending = chat.sending.lock().unwrap();
        assert!(release(&id).is_err());
        drop(sending);
        assert!(release(&id).is_ok());
        assert!(call("smoke", "poll").is_err());
    }
}
