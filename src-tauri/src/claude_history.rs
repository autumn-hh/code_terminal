use super::{same_workspace, Response, MAX_BYTES};
use serde_json::{json, Value};
use std::{
    env, fs,
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};
use uuid::Uuid;

fn config_dir() -> Option<PathBuf> {
    env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .map(|home| PathBuf::from(home).join(".claude"))
        })
}

fn project_dir(cwd: &str) -> Option<PathBuf> {
    let key: String = cwd
        .trim_end_matches(std::path::is_separator)
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(config_dir()?.join("projects").join(key))
}

pub(super) fn models(cwd: &str) -> Response {
    let mut settings = json!({"env":{}});
    for path in [
        config_dir().map(|p| p.join("settings.json")),
        Some(Path::new(cwd).join(".claude/settings.json")),
        Some(Path::new(cwd).join(".claude/settings.local.json")),
    ]
    .into_iter()
    .flatten()
    {
        let raw = match fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err("无法读取 Claude 模型配置".into()),
        };
        let v = serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}'))
            .map_err(|_| "Claude 模型配置格式错误")?;
        if v["model"].is_string() {
            settings["model"] = v["model"].clone();
        }
        if let Some(vars) = v["env"].as_object() {
            settings["env"]
                .as_object_mut()
                .unwrap()
                .extend(vars.clone());
        }
    }
    let get = |key: &str| {
        env::var(key)
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| settings["env"][key].as_str().map(String::from))
            .filter(|s| !s.trim().is_empty())
    };
    let mut labels = json!({});
    for alias in ["opus", "sonnet", "haiku"] {
        if let Some(id) = get(&format!("ANTHROPIC_DEFAULT_{}_MODEL", alias.to_uppercase())) {
            labels[alias] = json!(id);
        }
    }
    if let Some(id) =
        get("ANTHROPIC_MODEL").or_else(|| settings["model"].as_str().map(String::from))
    {
        labels[""] = labels.get(&id).cloned().unwrap_or(json!(id));
    }
    Ok(labels)
}

fn history_alias(labels: &Value, model: &str) -> &'static str {
    let aliases = ["opus", "sonnet", "haiku"];
    aliases.into_iter().find(|a| labels[*a] == model || model == *a)
        .or_else(|| aliases.into_iter().find(|a| {
            labels[*a].is_null() && model.starts_with("claude-") && model.split('-').any(|part| part == *a)
        }))
        .unwrap_or("")
}

fn transcript(
    path: &Path,
    cwd: &str,
    id: &str,
    preview: bool,
) -> Option<(String, Vec<Value>, String)> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut reader = BufReader::new(fs::File::open(path).ok()?);
    let mut turns = std::collections::VecDeque::new();
    let mut title = String::new();
    let mut model = String::new();
    let mut bytes = 0;
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader
            .by_ref()
            .take(MAX_BYTES as u64)
            .read_until(10, &mut line)
            .ok()?
            == 0
        {
            break;
        }
        if line.len() == MAX_BYTES && line.last() != Some(&10) {
            reader.skip_until(10).ok()?;
            continue;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&line) else {
            continue;
        };
        let user = v["type"] == "user";
        if (!user && v["type"] != "assistant")
            || v["sessionId"] != id
            || v["isMeta"] == true
            || v["isSidechain"] == true
        {
            continue;
        }
        let actual = v["cwd"].as_str()?;
        if cwd != actual && !same_workspace(cwd, actual) {
            return None;
        }
        let content = &v["message"]["content"];
        let text = match content {
            Value::String(s) => s.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => continue,
        };
        if text.trim().is_empty() {
            continue;
        }
        if user && title.is_empty() {
            title = text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(90)
                .collect();
            if preview {
                break;
            }
        }
        if !user {
            if let Some(m) = v["message"]["model"].as_str() {
                model = m.into();
            }
        }
        let item = if user {
            json!({"id":"user","type":"userMessage","content":[{"type":"text","text":text}]})
        } else {
            json!({"id":"reply","type":"agentMessage","text":text})
        };
        bytes += text.len();
        turns.push_back((text.len(),json!({"id":v["uuid"].as_str().map(String::from).unwrap_or_else(|| Uuid::new_v4().to_string()),"status":"completed","items":[item]})));
        while turns.len() > 100 || bytes > MAX_BYTES {
            bytes -= turns.pop_front()?.0;
        }
    }
    (!title.is_empty()).then(|| (title, turns.into_iter().map(|(_, t)| t).collect(), model))
}

pub(super) fn list(cwd: &str) -> Value {
    let Some(dir) = project_dir(cwd) else {
        return json!([]);
    };
    list_in(&dir, cwd)
}

fn list_in(dir: &Path, cwd: &str) -> Value {
    let mut files = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension()? != "jsonl" {
                return None;
            }
            let id = Uuid::parse_str(path.file_stem()?.to_str()?)
                .ok()?
                .to_string();
            let time = entry
                .metadata()
                .ok()?
                .modified()
                .ok()?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_secs();
            Some((time, id, path))
        })
        .collect::<Vec<_>>();
    files.sort_unstable_by(|a, b| b.cmp(a));
    Value::Array(
        files
            .into_iter()
            .filter_map(|(time, id, path)| {
                let (title, _, _) = transcript(&path, cwd, &id, true)?;
                Some(json!({"id":id,"cwd":cwd,"updatedAt":time,"title":title,"provider":"claude"}))
            })
            .collect(),
    )
}

pub(super) fn delete(cwd: &str, id: &str) -> Result<(), String> {
    delete_in(&project_dir(cwd).ok_or("未找到 Claude 配置目录")?, cwd, id)
}

fn delete_in(dir: &Path, cwd: &str, id: &str) -> Result<(), String> {
    let id = Uuid::parse_str(id).map_err(|_| "Claude 会话 ID 无效")?.to_string();
    if !dir.ancestors().take(3).all(super::claude_chat::history_directory) {
        return Err("Claude 历史目录不可用或包含链接".into());
    }
    let path = dir.join(format!("{id}.jsonl"));
    transcript(&path, cwd, &id, false).ok_or("未找到当前项目的 Claude 会话")?;
    fs::remove_file(path).map_err(|e| format!("无法删除 Claude 会话：{e}"))
}

pub(super) fn restore(cwd: &str, id: &str) -> Response {
    let path = project_dir(cwd)
        .ok_or("未找到 Claude 配置目录")?
        .join(format!("{id}.jsonl"));
    let (_, turns, model) =
        transcript(&path, cwd, id, false).ok_or("未找到当前项目的 Claude 会话")?;
    let alias = history_alias(&models(cwd).unwrap_or_default(), &model);
    Ok(json!({"turns":turns,"model":alias}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_history_lists_older_sessions_in_project_only() {
        let dir = env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let cwd = dir.to_str().unwrap();
        for n in 0..52 {
            let id = Uuid::new_v4().to_string();
            let path = dir.join(format!("{id}.jsonl"));
            let workspace = if n == 51 { ".." } else { cwd };
            let row = json!({"sessionId":id,"cwd":workspace,"type":"user","message":{"content":"test"}});
            fs::write(&path, row.to_string()).unwrap();
            let time = UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + n);
            fs::File::options().write(true).open(path).unwrap().set_modified(time).unwrap();
        }
        let rows = list_in(&dir, cwd);
        assert_eq!(rows.as_array().unwrap().len(), 51);
        assert_eq!(rows[0]["updatedAt"], 1_700_000_050);
        assert_eq!(rows[50]["updatedAt"], 1_700_000_000);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn delete_only_the_matching_claude_transcript() {
        let id = Uuid::new_v4().to_string();
        let root = env::temp_dir().join(&id);
        let dir = root.join("projects/fixture");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{id}.jsonl"));
        let row = json!({"sessionId":id,"cwd":".","type":"user","message":{"content":"test"}});
        fs::write(&path, row.to_string()).unwrap();
        let other = dir.join(format!("{}.jsonl", Uuid::new_v4()));
        fs::write(&other, "other").unwrap();
        assert!(delete_in(&dir, "..", &id).is_err());
        assert!(delete_in(&dir, ".", "../bad").is_err());
        assert!(path.is_file());
        delete_in(&dir, ".", &id).unwrap();
        assert!(!path.exists());
        assert_eq!(fs::read_to_string(other).unwrap(), "other");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn restore_claude_model_when_aliases_are_implicit() {
        assert_eq!(history_alias(&json!({}), "claude-sonnet-4-5"), "sonnet");
        assert_eq!(history_alias(&json!({}), "claude-3-5-haiku-20241022"), "haiku");
        assert_eq!(history_alias(&json!({"opus":"custom"}), "custom"), "opus");
        assert_eq!(history_alias(&json!({"opus":"custom"}), "claude-opus-4"), "");
        assert_eq!(history_alias(&json!({}), "unknown"), "");
    }

    #[test]
    fn history_filters_project_and_tool_output() {
        let path = env::temp_dir().join(Uuid::new_v4().to_string());
        let line = |kind: &str, content: Value| {
            json!({"sessionId":"test","cwd":".","type":kind,"message":{"content":content}})
                .to_string()
        };
        fs::write(
            &path,
            [
                line("user", json!("first")),
                line("user", json!([{"type":"tool_result","content":"private"}])),
                line("assistant", json!([{"type":"text","text":"answer"}])),
            ]
            .join("\n"),
        )
        .unwrap();
        let (title, turns, _) = transcript(&path, ".", "test", false).unwrap();
        assert_eq!(title, "first");
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[1]["items"][0]["text"], "answer");
        assert!(transcript(&path, "..", "test", true).is_none());
        assert!(transcript(&path, ".", "other", true).is_none());
        fs::remove_file(path).unwrap();
    }

    #[test]
    #[ignore = "requires local Claude history and model configuration"]
    fn local_claude_history() {
        let cwd = env::current_dir().unwrap();
        let cwd = cwd.parent().unwrap().to_str().unwrap();
        let rows = list(cwd);
        let id = rows[0]["id"].as_str().unwrap();
        let snapshot = restore(cwd, id).unwrap();
        assert!(!snapshot["turns"].as_array().unwrap().is_empty());
        for name in ["sonnet", "opus", "haiku"] {
            assert!(models(cwd).unwrap()[name].is_string());
        }
    }
}
