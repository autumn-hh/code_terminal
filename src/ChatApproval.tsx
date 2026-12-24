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
