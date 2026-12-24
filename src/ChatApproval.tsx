import { useState } from "react";
import type { Prompt, Turn } from "./chatStream";

export function ChatApproval({
  prompt,
  turns,
  busy,
  respond,
}: {
  prompt: Prompt;
  turns: Turn[];
  busy: boolean;
  respond: (result: object) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const p = prompt.params;
  if (prompt.method === "mcpServer/elicitation/request") {
    const schema = p.requestedSchema;
    const fields = Object.keys(schema?.properties ?? {}).length > 0 || !!schema?.required?.length;
    return (
      <form className="chat-approval" onSubmit={(event) => {
        event.preventDefault();
        const input = event.currentTarget.elements.namedItem("answer") as HTMLTextAreaElement | null;
        let content = {};
        if (input) {
          try {
            content = JSON.parse(input.value);
            if (!content || typeof content !== "object" || Array.isArray(content) ||
                schema?.required?.some((key) => !Object.prototype.hasOwnProperty.call(content, key))) throw Error();
          } catch {
            input.setCustomValidity("请填写包含全部必填字段的 JSON 对象");
            input.reportValidity();
            return;
          }
        }
        respond({ action: "accept", content });
      }}>
        <strong>MCP 授权 · {p.serverName}</strong>
        <pre>{p.message}</pre>
        {p.mode === "url" && <p>请核对并复制网址到浏览器完成授权后再确认。{p.url}</p>}
        {fields && <>
          <pre>{JSON.stringify(schema, null, 2)}</pre>
          <textarea name="answer" required aria-label="MCP 表单 JSON" placeholder="填写 JSON 对象" onChange={(e) => e.target.setCustomValidity("")} />
        </>}
        <button type="button" disabled={busy} onClick={() => respond({ action: "decline" })}>拒绝</button>
        <button className="chat-primary" disabled={busy}>{p.mode === "url" ? "已完成授权" : "允许本次"}</button>
      </form>
    );
  }
  if (p.questions) {
    const questions = p.questions;
    return (
      <form
        className="chat-approval"
        onSubmit={(event) => {
          event.preventDefault();
          respond({ answers: Object.fromEntries(questions.map((q) => [q.id, { answers: [values[q.id]] }])) });
        }}
      >
        {questions.map((q) => (
          <fieldset key={q.id} disabled={busy}>
            <legend>{q.question}</legend>
            {q.options?.map((o) => (
              <button
                type="button"
                key={o.label}
                title={o.description}
                aria-pressed={values[q.id] === o.label}
                onClick={() => setValues({ ...values, [q.id]: o.label })}
              >
                {o.label} <small>{o.description}</small>
              </button>
            ))}
            <input
              required
              aria-label={q.question}
              placeholder="输入回答"
              autoComplete="off"
              type={q.isSecret ? "password" : "text"}
              value={values[q.id] ?? ""}
              onChange={(event) => setValues({ ...values, [q.id]: event.target.value })}
            />
          </fieldset>
        ))}
        <button className="chat-primary" disabled={busy}>
          提交回答
        </button>
      </form>
    );
  }
  const files = turns[turns.length - 1]?.items.find((i) => i.id === p.itemId)?.changes;
  return (
    <section className="chat-approval" aria-label="请求确认">
      <strong>{prompt.method.includes("fileChange") ? "允许修改文件？" : "允许执行此操作？"}</strong>
      {p.reason && <p>{p.reason}</p>}
      {p.networkApprovalContext && (
        <p>
          {p.networkApprovalContext.protocol} · {p.networkApprovalContext.host}
        </p>
      )}
      {p.cwd && <p>{p.cwd}</p>}
      {p.command && <pre>{p.command}</pre>}
      {p.grantRoot && <p>会话写入范围 {p.grantRoot}</p>}
      {files?.map((file) => (
        <details key={file.path}>
          <summary>{file.path}</summary>
          <pre>{file.diff}</pre>
        </details>
      ))}
      <button disabled={busy} onClick={() => respond({ decision: "decline" })}>
        拒绝
      </button>
      <button className="chat-primary" disabled={busy} onClick={() => respond({ decision: "accept" })}>
        允许本次
      </button>
    </section>
  );
}
