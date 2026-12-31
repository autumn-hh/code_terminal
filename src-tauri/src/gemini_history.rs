//! Gemini CLI's project registry, legacy JSON sessions and append-only JSONL sessions.
use super::{same_workspace, Response, MAX_BYTES};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    env, fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

fn config_dir() -> Option<PathBuf> {
    env::var_os("GEMINI_CLI_HOME")
        .filter(|s| !s.is_empty())
        .or_else(|| env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }))
        .map(|home| PathBuf::from(home).join(".gemini"))
}

fn read_json(path: &Path, limit: u64) -> Option<Value> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    serde_json::from_reader(fs::File::open(path).ok()?.take(limit)).ok()
}

fn hash(path: &str) -> String {
    #[cfg(windows)]
    let path = path.trim_start_matches(r"\\?\").replace('/', "\\");
    format!("{:x}", Sha256::digest(path.as_bytes()))
}

fn project_dirs(root: &Path, cwd: &str) -> Vec<PathBuf> {
    let tmp = root.join("tmp");
    let mut dirs = vec![tmp.join(hash(cwd))];
    if let Some(registry) = read_json(&root.join("projects.json"), 1 << 20) {
        if let Some(projects) = registry["projects"].as_object() {
            for (project, value) in projects {
                let Some(slug) = value.as_str() else { continue };
                if slug.is_empty() || !slug.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                {
                    continue;
                }
                if project == cwd
                    || (cfg!(windows) && project.eq_ignore_ascii_case(cwd))
                    || same_workspace(cwd, project)
                {
                    let dir = tmp.join(slug);
                    if let Ok(owner) = fs::read_to_string(dir.join(".project_root")) {
                        if owner.trim() != project && !same_workspace(cwd, owner.trim()) {
                            continue;
                        }
                    }
                    dirs.push(dir);
                    break;
                }
            }
        }
    }
    dirs
}

fn files(cwd: &str) -> Vec<(u64, PathBuf)> {
    let Some(root) = config_dir() else {
        return vec![];
    };
    files_in(&root, cwd)
}

fn files_in(root: &Path, cwd: &str) -> Vec<(u64, PathBuf)> {
    let mut files = Vec::new();
    for dir in project_dirs(root, cwd) {
        let chats = dir.join("chats");
        if ![&dir, &chats]
            .iter()
            .all(|p| p.symlink_metadata().is_ok_and(|m| m.is_dir()))
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(chats) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("session-")
                || !(name.ends_with(".jsonl") || name.ends_with(".json"))
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if !meta.is_file() {
                continue;
            }
            if let Ok(time) = meta.modified() {
                files.push((
                    time.duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_secs(),
                    path,
                ));
            }
        }
    }
    files.sort_unstable_by(|a, b| b.cmp(a));
    files
}

fn valid_model(id: &str) -> bool {
    id.is_empty() || super::claude_cli::valid_gemini_model(id)
}

fn message_text(msg: &Value) -> String {
    let text = match &msg["content"] {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|p| p["thought"] != true)
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    };
    // The CLI records its initial workspace description as a separate user message.
    if msg["type"] == "user"
        && text.starts_with("<session_context>")
        && text.trim_end().ends_with("</session_context>")
    {
        return String::new();
    }
    text
}

// Gemini writes repeated message IDs in place and can rewind or edit earlier messages.
fn apply(messages: &mut Vec<Value>, mut record: Value) {
    if let Some(id) = record["$rewindTo"].as_str() {
        messages.truncate(messages.iter().position(|m| m["id"] == id).unwrap_or(0));
    } else if let Some(patch) = record.get("$patch") {
        for update in
            std::iter::once(patch).chain(patch["updates"].as_array().into_iter().flatten())
        {
            if update["id"].is_string() && update.get("content").is_some() {
                if let Some(msg) = messages.iter_mut().find(|m| m["id"] == update["id"]) {
                    msg["content"] = update["content"].clone();
                }
            }
        }
        if let Some(ids) = patch["removeIds"].as_array() {
            messages.retain(|m| !ids.contains(&m["id"]));
        }
    } else if record["id"].is_string() {
        if let Some(msg) = messages.iter_mut().find(|m| m["id"] == record["id"]) {
            *msg = record;
        } else {
            messages.push(record);
        }
    } else if let Some(replacement) = record
        .pointer_mut("/$set/messages")
        .and_then(Value::as_array_mut)
    {
        *messages = std::mem::take(replacement);
    }
}

struct Session {
    id: String,
    title: String,
    messages: Vec<Value>,
}

fn transcript(
    path: &Path,
    expected_hash: &str,
    requested: Option<&str>,
    preview: bool,
) -> Option<Session> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let jsonl = path.extension()? == "jsonl";
    let mut reader = BufReader::new(fs::File::open(path).ok()?.take((MAX_BYTES * 4) as u64));
    let mut header: Value = if jsonl {
        serde_json::from_str(&reader.by_ref().lines().next()?.ok()?).ok()?
    } else {
        serde_json::from_reader(&mut reader).ok()?
    };
    let id = Uuid::parse_str(header["sessionId"].as_str()?)
        .ok()?
        .to_string();
    if header["projectHash"] != expected_hash
        || header["kind"] == "subagent"
        || requested.is_some_and(|v| v != id)
    {
        return None;
    }
    let mut messages = header["messages"]
        .as_array_mut()
        .map(std::mem::take)
        .unwrap_or_default();
    if jsonl {
        for line in reader.lines().map_while(Result::ok) {
            let Ok(record) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let user =
                preview && record["type"] == "user" && !message_text(&record).trim().is_empty();
            apply(&mut messages, record);
            if user {
                break;
            }
        }
    }
    let text = messages
        .iter()
        .filter(|m| m["type"] == "user")
        .map(message_text)
        .find(|s| !s.trim().is_empty())?;
    let title = text
        .chars()
        .take(90)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    Some(Session {
        id,
        title,
        messages,
    })
}

pub(super) fn list(cwd: &str) -> Value {
    list_sessions(cwd, files(cwd))
}

fn list_sessions(cwd: &str, files: Vec<(u64, PathBuf)>) -> Value {
    let expected = hash(cwd);
    let mut seen = HashSet::new();
    Value::Array(files.into_iter().filter_map(|(time, path)| {
        let s = transcript(&path, &expected, None, true)?;
        seen.insert(s.id.clone()).then(||json!({"id":s.id,"cwd":cwd,"updatedAt":time,"title":s.title,"provider":"gemini"}))
    }).collect())
}

pub(super) fn models(cwd: &str) -> Value {
    let mut ids = vec![];
    let mut add = |id: &str| {
        if !id.is_empty() && valid_model(id) && !ids.iter().any(|s| s == id) {
            ids.push(id.to_owned());
        }
    };
    if let Ok(model) = env::var("GEMINI_MODEL") {
        add(&model);
    }
    for dir in std::iter::once(Path::new(cwd).join(".gemini")).chain(config_dir()) {
        if let Some(settings) = read_json(&dir.join("settings.json"), 1 << 20) {
            if let Some(id) = settings["model"]["name"]
                .as_str()
                .or_else(|| settings["model"].as_str())
            {
                add(id);
            }
        }
    }
    for alias in ["auto", "pro", "flash", "flash-lite"] {
        add(alias);
    }
    let expected = hash(cwd);
    for (_, path) in files(cwd).into_iter().take(5) {
        if let Some(s) = transcript(&path, &expected, None, false) {
            for m in s.messages.iter().rev().filter(|m| m["type"] == "gemini") {
                if let Some(model) = m["model"].as_str() {
                    add(model);
                }
            }
        }
    }
    json!(ids)
}

pub(super) fn delete(cwd: &str, id: &str) -> Result<(), String> {
    delete_in(&config_dir().ok_or("未找到 Gemini 配置目录")?, cwd, id)
}

fn delete_in(root: &Path, cwd: &str, id: &str) -> Result<(), String> {
    let id = Uuid::parse_str(id).map_err(|_| "Gemini 会话 ID 无效")?.to_string();
    if !super::claude_chat::history_directory(root)
        || !super::claude_chat::history_directory(&root.join("tmp"))
    {
        return Err("Gemini 历史目录不可用或包含链接".into());
    }
    let expected = hash(cwd);
    let mut removed = false;
    // Migration can leave both a legacy JSON and a JSONL file for one UUID.
    let mut seen = HashSet::new();
    for (_, path) in files_in(root, cwd) {
        if !seen.insert(path.clone())
            || !path.ancestors().skip(1).take(2).all(super::claude_chat::history_directory)
            || transcript(&path, &expected, Some(&id), true).is_none()
        {
            continue;
        }
        fs::remove_file(&path).map_err(|e| format!("无法删除 Gemini 会话：{e}"))?;
        removed = true;
    }
    if !removed { return Err("未找到当前项目的 Gemini 会话".into()); }
    Ok(())
}

pub(super) fn restore(cwd: &str, id: &str) -> Response {
    let expected = hash(cwd);
    let s = files(cwd)
        .into_iter()
        .find_map(|(_, path)| transcript(&path, &expected, Some(id), false))
        .ok_or("未找到当前项目的 Gemini 会话")?;
    let mut turns = vec![];
    let mut model = "";
    let mut bytes = 0;
    for msg in s.messages.iter().rev() {
        let user = msg["type"] == "user";
        if !user && msg["type"] != "gemini" {
            continue;
        }
        if !user && model.is_empty() {
            model = msg["model"]
                .as_str()
                .filter(|s| valid_model(s))
                .unwrap_or("");
        }
        let text = message_text(msg);
        if text.trim().is_empty() {
            continue;
        }
        bytes += text.len();
        if bytes > MAX_BYTES || turns.len() == 100 {
            break;
        }
        let item = if user {
            json!({"id":"user","type":"userMessage","content":[{"type":"text","text":text}]})
        } else {
            json!({"id":"reply","type":"agentMessage","text":text})
        };
        turns.push(json!({"id":msg["id"],"status":"completed","items":[item]}));
    }
    turns.reverse();
    Ok(json!({"turns":turns,"model":model}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_history_lists_older_sessions_and_keeps_newest_copy() {
        let root = env::temp_dir().join(Uuid::new_v4().to_string());
        let cwd = root.to_str().unwrap();
        let chats = root.join("tmp").join(hash(cwd)).join("chats");
        fs::create_dir_all(&chats).unwrap();
        for n in 0..52 {
            let path = chats.join(format!("session-{n}.json"));
            let id = Uuid::from_u128((n % 51) as u128).to_string();
            let row = json!({"sessionId":id,"projectHash":hash(cwd),
                "messages":[{"type":"user","content":"test"}]});
            fs::write(&path, row.to_string()).unwrap();
            let time = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + n);
            fs::File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
        }
        let rows = list_sessions(cwd, files_in(&root, cwd));
        assert_eq!(rows.as_array().unwrap().len(), 51);
        assert_eq!(rows[0]["updatedAt"], 1_700_000_051);
        assert_eq!(rows[50]["updatedAt"], 1_700_000_001);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delete_gemini_json_and_jsonl_only_for_requested_project_and_id() {
        let id = Uuid::new_v4().to_string();
        let root = env::temp_dir().join(&id);
        let cwd = root.to_str().unwrap();
        let chats = root.join("tmp").join(hash(cwd)).join("chats");
        fs::create_dir_all(&chats).unwrap();
        let mut row = json!({"sessionId":id,"projectHash":hash(cwd),
            "messages":[{"type":"user","content":"fixture"}]});
        let old = chats.join("session-test.json");
        let new = chats.join("session-test.jsonl");
        fs::write(&old, row.to_string()).unwrap();
        fs::write(&new, row.to_string()).unwrap();
        let other = chats.join("session-other.json");
        row["projectHash"] = json!(hash("other"));
        fs::write(&other, row.to_string()).unwrap();
        assert!(delete_in(&root, cwd, &Uuid::new_v4().to_string()).is_err());
        assert!(delete_in(&root, cwd, "../bad").is_err());
        assert!(old.is_file() && new.is_file());
        delete_in(&root, cwd, &id).unwrap();
        assert!(!old.exists() && !new.exists() && other.is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn gemini_legacy_and_jsonl_project_isolation() {
        let id = Uuid::new_v4().to_string();
        let root = env::temp_dir().join(&id);
        let cwd = root.to_str().unwrap();
        let dir = root.join("tmp/workbench");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            root.join("projects.json"),
            json!({"projects":{(cwd):"workbench"}}).to_string(),
        )
        .unwrap();
        assert!(project_dirs(&root, cwd).contains(&dir));
        fs::write(dir.join(".project_root"), "wrong-project").unwrap();
        assert!(!project_dirs(&root, cwd).contains(&dir));
        let path = root.join("session-test.jsonl");
        let mut header = json!({"sessionId":id,"projectHash":hash(cwd)});
        let user = json!({"id":"u","type":"user","content":[{"text":"Hello"},{"inlineData":{}}]});
        let reply = json!({"id":"g","type":"gemini","model":"gemini-2.5-pro","content":"partial"});
        let lines = [
            header.clone(),
            json!({"id":"context","type":"user","content":[{"text":"<session_context>workspace</session_context>"}]}),
            user.clone(),
            reply.clone(),
            reply.clone(),
            json!({"$patch":{"id":"g","content":"answer"}}),
            json!({"id":"u2","type":"user","content":"removed"}),
            json!({"$rewindTo":"u2"}),
        ];
        fs::write(
            &path,
            lines
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n"),
        )
        .unwrap();
        let session = transcript(&path, &hash(cwd), Some(&id), false).unwrap();
        assert_eq!(session.title, "Hello");
        assert_eq!(session.messages.len(), 3);
        assert_eq!(
            transcript(&path, &hash(cwd), None, true).unwrap().title,
            "Hello"
        );
        assert_eq!(message_text(&session.messages[2]), "answer");
        assert!(transcript(&path, &hash("other"), None, true).is_none());
        assert!(transcript(&path, &hash(cwd), Some("other"), false).is_none());
        let path = root.join("session-test.json");
        header["messages"] = json!([user, reply]);
        fs::write(&path, header.to_string()).unwrap();
        assert_eq!(
            transcript(&path, &hash(cwd), None, true).unwrap().title,
            "Hello"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn gemini_model_whitelist() {
        for id in [
            "",
            "auto",
            "pro",
            "flash",
            "flash-lite",
            "gemini-3.1-pro-preview",
        ] {
            assert!(valid_model(id));
        }
        for id in [
            "--resume",
            "gemini-2&exit",
            "gemini-2 --yolo",
            "gemini-%PATH%",
        ] {
            assert!(!valid_model(id));
        }
    }
}
