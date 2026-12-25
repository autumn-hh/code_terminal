//! Fixed project-memory operations for both the desktop and Web chat rooms.
use super::{connected_session, same_workspace, validate_thread, Response, Session, RPC_TIMEOUT};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{path::Path, time::Instant};
use tokio::sync::Semaphore;

const SERVERS: [&str; 2] = ["project-context", "project-context-mcp"];
const UNAVAILABLE: &str = "项目记忆暂不可用，请检查主机的 Codex CLI 和 project-context MCP";
static CONNECTIONS: Semaphore = Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(tag = "action", deny_unknown_fields)]
enum Request {
    #[serde(rename = "roomMemory")]
    Read { query: String },
    #[serde(rename = "saveRoomMemory")]
    Save {
        #[serde(rename = "roomId")]
        room_id: String,
        title: String,
        content: String,
    },
}

fn operation(request: Value) -> Result<(&'static str, Value), String> {
    match serde_json::from_value(request).map_err(|_| "项目记忆请求格式无效")? {
        Request::Read { query } => {
            let query = query.trim();
            if query.is_empty() {
                return Ok(("memory_list", json!({"status":"active", "limit":20})));
            }
            if query.chars().count() > 256 || query.contains('\0') {
                return Err("搜索词无效或超过 256 字".into());
            }
            if sensitive(query) {
                return Err("请先移除敏感信息和 Git 差异".into());
            }
            Ok(("project_search", json!({"query":query, "limit":30})))
        }
        Request::Save {
            room_id,
            title,
            content,
        } => {
            let title = title.trim();
            let content = content.trim();
            if room_id.is_empty()
                || room_id.len() > 64
                || !room_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                || title.is_empty()
                || title.chars().count() > 120
                || title.contains(char::is_control)
                || content.is_empty()
                || content.chars().count() > 4000
                || content.contains('\0')
            {
                return Err("讨论标识、标题或结论无效".into());
            }
            if sensitive(title) || sensitive(content) {
                return Err("请先移除敏感信息和 Git 差异".into());
            }
            // The MCP deduplicates identical retries within a project and source kind.
            let event = Sha256::digest(json!([room_id, title, content]).to_string().as_bytes());
            Ok((
                "memory_remember",
                json!({
                    "type":"decision", "title":title, "content":content, "status":"active",
                    "sourceKind":"code-terminal-room", "sourceRef":format!("room:{room_id}"),
                    "externalEventId":format!("{event:x}")
                }),
            ))
        }
    }
}

fn sensitive(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    if [
        "private key-----",
        "diff --git ",
        "bearer ",
        "sk-proj-",
        "sk-ant-",
        "github_pat_",
        "ghp_",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return true;
    }
    let compact: String = lower
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '"' | '\''))
        .collect();
    [
        "password",
        "passwd",
        "api_key",
        "api-key",
        "apikey",
        "token",
        "client_secret",
        "密码",
        "密钥",
    ]
    .iter()
    .any(|name| {
        compact
            .match_indices(name)
            .any(|(pos, _)| compact[pos + name.len()..].starts_with(['=', ':', '：']))
    })
}

// Change only the ephemeral thread. Never copy server credentials or edit the user's config.
fn overrides(config: &Value, memory_only: bool) -> Result<(Value, Option<&'static str>), String> {
    let servers = config["config"]["mcp_servers"].as_object();
    let selected = SERVERS.into_iter().find(|name| {
        servers
            .and_then(|s| s.get(*name))
            .is_some_and(|s| s["enabled"] != false)
    });
    if memory_only && selected.is_none() {
        return Err("请在主机的 Codex 中启用 project-context MCP".into());
    }
    let mut disabled = json!({});
    for name in servers.into_iter().flat_map(|s| s.keys()) {
        let disable = if memory_only {
            Some(name.as_str()) != selected
        } else {
            SERVERS.contains(&name.as_str())
        };
        if disable {
            disabled[name] = json!({"enabled":false});
        }
    }
    Ok((json!({"mcp_servers":disabled}), selected))
}

pub(super) fn discussion_config(chat: &Session) -> Response {
    let config = chat
        .call("config/read", json!({"cwd":chat.cwd}))
        .map_err(|_| UNAVAILABLE)?;
    Ok(overrides(&config, false)?.0)
}

fn memory_id(row: &Value) -> Option<&str> {
    row["id"].as_str().filter(|id| {
        row["status"] == "active" && id.starts_with("mem_") && (5..=128).contains(&id.len())
    })
}

fn output(tool: &str, result: &Value, project_id: &str) -> Response {
    if tool == "memory_remember" {
        return Ok(json!({"id": memory_id(result).ok_or(UNAVAILABLE)?}));
    }
    let rows = result.as_array().ok_or(UNAVAILABLE)?;
    let mut items = Vec::new();
    for row in rows.iter().take(100) {
        if (!row["projectId"].is_null() && row["projectId"] != project_id)
            || ((tool == "project_search" || !row["kind"].is_null()) && row["kind"] != "memory")
        {
            continue;
        }
        let (Some(id), Some(title), Some(content)) = (
            memory_id(row),
            row["title"].as_str(),
            row["content"].as_str(),
        ) else {
            continue;
        };
        if title.trim().is_empty()
            || content.trim().is_empty()
            || sensitive(title)
            || sensitive(content)
        {
            continue;
        }
        items.push(json!({
            "id": id,
            "title": title.chars().take(160).collect::<String>(),
            "content": content.chars().take(4000).collect::<String>()
        }));
    }
    Ok(Value::Array(items))
}

// During indexing, project_search can report a partial live scan containing
// only source files. Use the most recent active memories for that short window.
fn search_recent(rows: &mut Vec<Value>, query: &str) {
    let query = query.to_lowercase();
    let words: Vec<_> = query
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect();
    let mut ranked = Vec::new();
    for row in rows.drain(..) {
        let text = format!(
            "{} {}",
            row["title"].as_str().unwrap_or_default(),
            row["content"].as_str().unwrap_or_default()
        )
        .to_lowercase();
        let score = if text.contains(&query) {
            usize::MAX
        } else {
            words.iter().filter(|w| text.contains(**w)).count()
        };
        if score > 0 {
            ranked.push((score, row));
        }
    }
    ranked.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    rows.extend(ranked.into_iter().map(|(_, row)| row));
}

pub(super) fn request(project: &str, cwd: &str, request: Value) -> Response {
    let (tool, mut args) = operation(request)?;
    let _permit = CONNECTIONS
        .try_acquire()
        .map_err(|_| "项目记忆繁忙，请稍后重试")?;
    let deadline = Instant::now() + RPC_TIMEOUT;
    let chat = connected_session(project, cwd).map_err(|_| UNAVAILABLE)?;
    let rpc = |method, params| {
        chat.call_until(method, params, deadline)
            .map_err(|_| UNAVAILABLE)
    };
    let (config, server) = overrides(&rpc("config/read", json!({"cwd":cwd}))?, true)?;
    let started = rpc(
        "thread/start",
        json!({
            "cwd":cwd, "ephemeral":true, "sandbox":"read-only", "approvalPolicy":"never", "config":config
        }),
    )?;
    let id = validate_thread(&started["thread"], cwd, None).map_err(|_| UNAVAILABLE)?;
    if started["sandbox"]["type"] != "readOnly" {
        return Err(UNAVAILABLE.into());
    }
    // No model turn or public chat session is created. A tool call waits for MCP startup.
    let call = |name: &str, arguments: Value| -> Response {
        let mut result = rpc(
            "mcpServer/tool/call",
            json!({
                "threadId":id, "server":server, "tool":name, "arguments":arguments
            }),
        )?;
        if result["isError"] == true {
            return Err(UNAVAILABLE.into());
        }
        let data = result["structuredContent"].take();
        if data.get("result").is_none() {
            return Err(UNAVAILABLE.into());
        }
        Ok(data)
    };
    if call("storage_status", json!({}))?["result"]["configured"] != true {
        return Err("主机尚未配置项目记忆存储".into());
    }
    // Reopening an existing project starts an index refresh on each short-lived
    // connection. Reuse its registration by path, never a client-supplied MCP id.
    let projects = call("project_list", json!({}))?;
    let registered = projects["result"]
        .as_array()
        .ok_or(UNAVAILABLE)?
        .iter()
        .find(|row| {
            row["archivedAt"].is_null()
                && row["rootPath"]
                    .as_str()
                    .is_some_and(|path| Path::new(path) == Path::new(cwd))
        });
    let opened = match registered {
        Some(row) => row.clone(),
        None => call("project_open", json!({"root":cwd, "mode":"auto"}))?["result"].take(),
    };
    if !opened["rootPath"]
        .as_str()
        .is_some_and(|path| same_workspace(cwd, path))
    {
        return Err("项目记忆与当前工作区不匹配".into());
    }
    let id = opened["id"]
        .as_str()
        .filter(|id| id.starts_with("prj_"))
        .ok_or(UNAVAILABLE)?;
    args["projectId"] = json!(id);
    let result = call(tool, args.clone())?;
    let mut response = if tool == "project_search" && result["partial"] == true {
        let recent = call(
            "memory_list",
            json!({"projectId":id, "status":"active", "limit":100}),
        )?;
        let mut items = output("memory_list", &recent["result"], id)?;
        search_recent(
            items.as_array_mut().ok_or(UNAVAILABLE)?,
            args["query"].as_str().ok_or(UNAVAILABLE)?,
        );
        items
    } else {
        output(tool, &result["result"], id)?
    };
    if let Some(items) = response.as_array_mut() {
        items.truncate(20);
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_enable_the_configured_project_context_server_for_the_bridge() {
        let config = json!({"config":{"mcp_servers":{
            "project-context": {"enabled":false},
            "project-context-mcp": {"command":"local"},
            "unrelated": {"command":"other"}
        }}});
        let (bridge, server) = overrides(&config, true).unwrap();
        assert_eq!(server, Some("project-context-mcp"));
        assert_eq!(
            bridge,
            json!({"mcp_servers":{
                "project-context":{"enabled":false}, "unrelated":{"enabled":false}
            }})
        );
        assert_eq!(
            overrides(&config, false).unwrap().0,
            json!({"mcp_servers":{
                "project-context":{"enabled":false}, "project-context-mcp":{"enabled":false}
            }})
        );
        let missing = json!({"config":{}});
        assert!(overrides(&missing, true).is_err());
        assert!(overrides(&missing, false).is_ok());
    }

    #[test]
    fn read_and_save_only_accept_bounded_fields_and_exclude_sensitive_text() {
        let save = |title: &str, content: &str| {
            operation(json!({
                "action":"saveRoomMemory", "roomId":"test", "title":title, "content":content
            }))
        };
        assert!(save(&"记".repeat(120), &"事".repeat(4000)).is_ok());
        assert!(save(&"记".repeat(121), "item").is_err());
        assert!(save("test", &"事".repeat(4001)).is_err());
        assert!(
            operation(json!({"action":"roomMemory", "query":"", "tool":"memory_list"})).is_err()
        );
        for text in [
            "token = example",
            "API_KEY: example",
            "密码：example",
            "diff --git a/example b/example",
        ] {
            assert!(save("test", text).is_err());
            assert!(operation(json!({"action":"roomMemory", "query":text})).is_err());
        }
        let rows = json!([
            {"id":"mem_ok", "title":"中", "content":"文", "status":"active", "kind":"memory"},
            {"id":"mem_other", "title":"other", "content":"x", "status":"active", "kind":"memory", "projectId":"prj_other"},
            {"id":"mem_hidden", "title":"test", "content":"PASSWORD=example", "status":"active", "kind":"memory"},
            {"id":"umem_other", "title":"other", "content":"x", "status":"active", "kind":"memory"}
        ]);
        assert_eq!(
            output("project_search", &rows, "prj_here").unwrap(),
            json!([{"id":"mem_ok", "title":"中", "content":"文"}])
        );
    }
}
