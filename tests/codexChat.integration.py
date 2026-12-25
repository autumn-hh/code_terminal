"""Exercise a real Codex CLI with a loopback-only model and temporary workspace."""

import os, tempfile, subprocess, socket, json, urllib.request, urllib.error, time, secrets
from pathlib import Path

with tempfile.TemporaryDirectory() as tmp:
    root = Path(__file__).resolve().parents[1]
    d = Path(tmp)
    token = secrets.token_hex(24)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    addr = "127.0.0.1:" + str(port)
    env = dict(
        os.environ,
        CODE_TERMINAL_ADDR=addr,
        CODE_TERMINAL_STATE=str(d / "state.json"),
        CODE_TERMINAL_DIST=str(root / "dist"),
        CODE_TERMINAL_TOKEN=token,
        CODEX_HOME=str(d / "cli"),
        GEMINI_CLI_HOME=tmp,
    )
    (d / "cli").mkdir()
    # Fixed local fixtures shadow external CLIs and never contact a provider.
    import sys

    fake = d / "fake.py"
    fake.write_text(
        r"""
import json, sys
from pathlib import Path
name, *args = sys.argv[1:]
text = sys.stdin.read()
if text in ("discussion", "follow-up"):
    if name == "claude":
        assert "--restricted" in args and "--strict-mcp-config" in args
        assert args[args.index("--tools") + 1] == "Read,Glob,Grep"
        assert "--no-session-persistence" in args
        print(json.dumps(dict(type="result", subtype="success", result="review")))
    elif name == "gemini":
        assert args[args.index("--approval-mode") + 1] == "plan"
        state = Path("gemini.discussion.session")
        if text == "discussion":
            state.write_text(args[args.index("--session-id") + 1])
        else:
            assert args[args.index("--resume") + 1] == state.read_text()
        print(json.dumps(dict(type="init", session_id=state.read_text())))
        print(json.dumps(dict(type="message", role="assistant", content="review", delta=True)))
        print(json.dumps(dict(type="result", status="success")))
    sys.exit(0)
assert text in ("first", "second")
state = Path(name + ".session")
if name == "gemini":
    assert args[args.index("--model") + 1] == "flash"
    assert args[args.index("--output-format") + 1] == "stream-json"
    assert args[args.index("--approval-mode") + 1] == ("default" if text == "first" else "auto_edit")
    if text == "first":
        state.write_text(args[args.index("--session-id") + 1])
    else:
        assert args[args.index("--resume") + 1] == state.read_text()
    print(json.dumps(dict(type="init", session_id=state.read_text())))
    print(json.dumps(dict(type="message", role="assistant", content=text, delta=True)))
    print(json.dumps(dict(type="result", status="success")))
elif name == "dsh":
    sid = "session-00000000-0000-4000-8000-000000000001"
    assert args[:2] == ["headless", "--json"] and args[-1] == "-"
    assert "read-only" in args and "--effort" not in args
    if text == "second":
        assert args[args.index("--session-id") + 1] == sid
    print(json.dumps(dict(type="final", sessionId=sid, reason=dict(kind="completed"), text=text)))
else:
    assert "dontAsk" in args
    flag = "--effort" if name == "claude" else "--reasoning-effort"
    assert args[args.index(flag) + 1] == "high"
    if name == "claude":
        assert args[args.index("--model") + 1] == "sonnet"
    if text == "first":
        state.write_text(args[args.index("--session-id") + 1])
    else:
        assert args[args.index("--resume") + 1] == state.read_text()
    print(json.dumps(dict(type="stream_event", event=dict(delta=dict(type="text_delta", text=text)))))
    print(json.dumps(dict(type="result", subtype="success", result=text)))
""",
        encoding="utf8",
    )
    providers = ("claude", "grok", "dsh", "gemini")
    for provider in providers:
        shim = d / (provider + (".cmd" if os.name == "nt" else ""))
        command = f'"{sys.executable}" "{fake}" {provider} '
        shim.write_text(
            ("@echo off\n" + command + "%*")
            if os.name == "nt"
            else ("#!/bin/sh\nexec " + command + '"$@"'),
            encoding="utf8",
        )
        shim.chmod(0o700)
    env["PATH"] = str(d) + os.pathsep + env["PATH"]
    import http.server, threading

    slow = threading.Event()
    slow_started = threading.Event()
    efforts = []

    class Backend(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            if body and not self.headers.get("Content-Encoding"):
                efforts.append(json.loads(body).get("reasoning", {}).get("effort"))
            print("local model request", self.path)
            if slow.is_set():
                slow_started.set()
                time.sleep(5)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()

            def emit(t, **kwargs):
                self.wfile.write(
                    (
                        "event: "
                        + t
                        + "\ndata: "
                        + json.dumps(dict(type=t, **kwargs))
                        + "\n\n"
                    ).encode()
                )
                self.wfile.flush()

            emit(
                "response.created",
                response={"id": "resp_test", "status": "in_progress"},
            )
            item = {
                "type": "message",
                "role": "assistant",
                "id": "msg_test",
                "content": [],
            }
            emit("response.output_item.added", output_index=0, item=item)
            for delta in ["hello ", "test"]:
                emit(
                    "response.output_text.delta",
                    item_id="msg_test",
                    output_index=0,
                    content_index=0,
                    delta=delta,
                )
                time.sleep(0.12)
            item["content"] = [dict(type="output_text", text="hello test")]
            emit("response.output_item.done", output_index=0, item=item)
            emit(
                "response.completed",
                response={
                    "id": "resp_test",
                    "status": "completed",
                    "output": [item],
                    "usage": dict(input_tokens=10, output_tokens=2, total_tokens=12),
                },
            )

    backend = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Backend)
    threading.Thread(target=backend.serve_forever, daemon=True).start()
    (d / "cli" / "config.toml").write_text(
        """model_provider = "localtest"
model = "gpt-5"
[model_providers.localtest]
name = "localtest"
base_url = "http://127.0.0.1:%d/v1"
wire_api = "responses"
"""
        % backend.server_port
    )
    exe = "code-terminal-server.exe" if os.name == "nt" else "code-terminal-server"
    proc = subprocess.Popen(
        [str(root / "src-tauri/target/debug" / exe)],
        cwd=d,
        env=env,
        stdout=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )

    def post(name, data, auth=True):
        req = urllib.request.Request(
            "http://" + addr + "/api/" + name,
            data=json.dumps(data).encode(),
            headers={
                "content-type": "application/json",
                "Authorization": "Bearer " + (token if auth else "wrong"),
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=50) as res:
                return json.load(res)
        except urllib.error.HTTPError as err:
            if not auth and err.code in (401, 403):
                return "blocked"
            raise RuntimeError(err.code, err.read().decode()[:240])

    try:
        for _ in range(100):
            with socket.socket() as probe:
                if probe.connect_ex(("127.0.0.1", port)) == 0:
                    break
            time.sleep(0.05)
        project = post("upsert_project", {"path": tmp})["activeProjectId"]

        def chat(action, **extra):
            return post(
                "codex_chat",
                {"projectId": project, "request": dict(action=action, **extra)},
            )

        assert (
            post(
                "codex_chat",
                {"projectId": project, "request": {"action": "open"}},
                False,
            )
            == "blocked"
        )
        print("auth ok")
        assert set(chat("providers")) == {"codex", *providers}
        assert "flash" in chat("geminiModels", provider="gemini")
        for provider in providers:
            sid = chat("open", provider=provider)["sessionId"]
            opts = {"provider": provider, "sessionId": sid}
            for message in ("first", "second"):
                chat(
                    "send",
                    **opts,
                    text=message,
                    model={"claude": "sonnet", "gemini": "flash"}.get(provider),
                    effort="high" if provider in ("claude", "grok") else None,
                    approvalMode="auto_edit" if message == "second" else None,
                )
                for _ in range(100):
                    snap = chat("snapshot", **opts)
                    if not snap["activeTurnId"]:
                        break
                    time.sleep(0.08)
                turn = snap["thread"]["turns"][-1]
                assert turn["status"] == "completed", turn
                assert turn["items"][-1]["text"] == message
            chat("close", **opts)
            print(provider, "fixture: two turns ok")
        for name in ("claude", "gemini", "codex", "dsh"):
            data = chat("open", provider=name, discussion=True, sandbox="read-only")
            opts = dict(provider=name, sessionId=data["sessionId"])
            assert data["sandbox"]["type"] == "readOnly"
            if name == "codex":
                assert data["approvalPolicy"] == "never"
            cursor = data.get("cursor", 0)
            messages = {
                "claude": ("discussion",),  # --no-session-persistence
                "dsh": ("first", "second"),
            }.get(name, ("discussion", "follow-up"))
            for message in messages:
                sent = chat("send", **opts, text=message, approvalMode="yolo")["turn"]
                for _ in range(150):
                    batch = chat("poll", **opts, after=cursor)
                    cursor = batch["cursor"]
                    done = [e["params"]["turn"] for e in batch["events"] if e["method"] == "turn/completed"]
                    if done:
                        break
                    time.sleep(.08)
                assert done and done[-1]["id"] == sent["id"] and done[-1]["status"] == "completed", done
            chat("close", **opts)
            print(name, "read-only discussion ok")
        data = chat("open", sandbox="read-only")
        sid = data["sessionId"]
        tid = data["thread"]["id"]
        print("open", data["sandbox"]["type"], data["approvalPolicy"])
        assert data["sandbox"]["type"] == "readOnly"
        try:
            assert isinstance(chat("models", sessionId=sid)["data"], list)
            print("models ok")
            assert chat("poll", after=0, sessionId=sid)["cursor"] >= 0
            print("poll ok")
            assert data["modelProvider"] == "localtest"
            chat("send", sessionId=sid, text="test offline", effort="high")
            events = []
            cursor = 0
            for _ in range(75):
                b = chat("poll", sessionId=sid, after=cursor)
                cursor = b["cursor"]
                events.extend(b["events"])
                if any(x["method"] == "turn/completed" for x in events):
                    break
                time.sleep(0.15)
            print([e["method"] for e in events][:24])
            assert any(e["method"] == "thread/tokenUsage/updated" for e in events)
            assert any(
                e["method"] == "turn/completed"
                and e["params"]["turn"]["status"] == "completed"
                for e in events
            )
            assert (
                "".join(
                    e["params"]["delta"]
                    for e in events
                    if e["method"] == "item/agentMessage/delta"
                )
                == "hello test"
            )
            assert chat("snapshot", sessionId=sid)["thread"]["id"] == tid
            assert "high" in efforts, efforts
            print("snapshot and effort ok")
        finally:
            chat("close", sessionId=sid)
            print("close ok")
        time.sleep(0.6)
        data = chat("open", threadId=tid, sandbox="read-only")
        sid = data["sessionId"]
        try:
            assert data["sandbox"]["type"] == "readOnly"
            print("resumed", len(data["thread"]["turns"]))
            assert data["thread"]["turns"][-1]["items"][-1]["text"] == "hello test"
            slow.set()
            reply = chat("send", sessionId=sid, text="interrupt test")
            assert slow_started.wait(4), "Codex has not reached the mock model"
            chat("interrupt", sessionId=sid, turnId=reply["turn"]["id"])
            for _ in range(50):
                events = chat("poll", sessionId=sid, after=0)["events"]
                if any(e["method"] == "turn/completed" for e in events):
                    break
                time.sleep(0.08)
            assert any(
                e["method"] == "turn/completed"
                and e["params"]["turn"]["status"] == "interrupted"
                for e in events
            )
        finally:
            chat("close", sessionId=sid)
    finally:
        proc.terminate()
        proc.wait()
        backend.shutdown()
        backend.server_close()
