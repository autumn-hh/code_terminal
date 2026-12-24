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
    )
    (d / "cli").mkdir()
    import http.server, threading

    slow = threading.Event()

    class Backend(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            print("local model request", self.path)
            if slow.is_set():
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
            chat("send", sessionId=sid, text="test offline")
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
            print("snapshot ok")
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
