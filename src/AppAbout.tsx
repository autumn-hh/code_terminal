import { useEffect, useState } from "react";
import { invoke } from "./tauriRuntime";
import { copyTerminalText } from "./terminalClipboard";

type BuildInfo = {
  version: string;
  revision: string;
  builtAt: string;
  platform: string;
  executable: string | null;
};

export function AppAbout() {
  const [info, setInfo] = useState<BuildInfo | null>();
  const [copyStatus, setCopyStatus] = useState("");

  useEffect(() => {
    invoke<BuildInfo>("desktop_build_info").then(setInfo, () => setInfo(null));
  }, []);

  const details = info && [
    `Code Terminal v${info.version}`,
    `Git 提交　${info.revision.replace(/-dirty$/, "（含未提交改动）")}`,
    `构建时间　${new Date(Number(info.builtAt) * 1000).toLocaleString()}`,
    `运行平台　${info.platform}`,
    `运行路径　${info.executable ?? "无法获取"}`,
  ].join("\n");

  return (
    <details className="app-about">
      <summary>关于 Code Terminal{info && ` v${info.version}`}</summary>
      {details ? (
        <>
          <div className="app-about-info">{details}</div>
          <div className="settings-command-grid">
            <button type="button" onClick={() => {
              copyTerminalText(details).then(() => setCopyStatus("已复制"), () => setCopyStatus("复制失败，请手动选择文本"));
            }}>复制版本信息（含路径）</button>
            <span role="status">{copyStatus}</span>
          </div>
        </>
      ) : info === null ? "无法读取版本信息" : "正在读取版本信息…"}
    </details>
  );
}
