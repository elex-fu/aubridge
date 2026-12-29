import { useEffect, useId, useState } from "react";
import { CopyBtn } from "./CopyButton";
import { buildConnectionExample, connectionProtocols, type ConnectionLanguage, type ConnectionProtocol } from "./connection-example-code";
import "./ConnectionExamples.css";

export function ConnectionExamples({ endpoint, model, initialProtocol = "other", protocol: selectedProtocol, onProtocolChange }: {
  endpoint: string; model: string; initialProtocol?: ConnectionProtocol | "other";
  protocol?: ConnectionProtocol; onProtocolChange?: (protocol: ConnectionProtocol) => void;
}) {
  const [localProtocol, setProtocol] = useState<ConnectionProtocol>(initialProtocol === "other" ? "chat" : initialProtocol);
  const protocol = selectedProtocol ?? localProtocol;
  const [language, setLanguage] = useState<ConnectionLanguage>("curl");
  const id = useId();
  useEffect(() => { setProtocol(initialProtocol === "other" ? "chat" : initialProtocol); }, [initialProtocol]);
  let example: ReturnType<typeof buildConnectionExample> | undefined;
  let failure = "";
  try { example = buildConnectionExample({ endpoint, model, protocol, language }); }
  catch (error) { failure = error instanceof Error ? error.message : "暂时无法生成连接示例。"; }
  return <details className="connection-examples">
    <summary>连接示例（不含 Key）</summary>
    <div className="connection-example-options">
      <label htmlFor={id + "-protocol"}>示例接口<select id={id + "-protocol"} value={protocol}
        onChange={event => {
          const next = event.target.value as ConnectionProtocol;
          setProtocol(next); onProtocolChange?.(next);
        }}>
        {(Object.keys(connectionProtocols) as ConnectionProtocol[]).map(value => <option key={value} value={value}>{connectionProtocols[value]}</option>)}
      </select></label>
      <label htmlFor={id + "-language"}>示例语言<select id={id + "-language"} value={language}
        onChange={event => setLanguage(event.target.value as ConnectionLanguage)}>
        <option value="curl">curl（macOS / Linux / WSL）</option>
        <option value="python">Python 3（标准库）</option>
      </select></label>
    </div>
    <p>先在运行环境中设置 <code>AUBRIDGE_API_KEY</code>，值为这份应用的 Key。示例不包含 Key，也不会替你发送请求。</p>
    <p>运行示例会发送 1 次真实请求，计入这份应用的用量。读取到模型目录不代表模型能回复；中断或报错后请先查看调用回执。</p>
    {protocol === "responses" && <p>Responses 使用流式输出，并关闭服务端存储；每次请求都要带上完整历史。下面会直接显示 SSE 事件。</p>}
    {example ? <>
      <p className="connection-example-address">本次地址 <code>{example.url}</code></p>
      <pre tabIndex={0} aria-label="连接示例代码"><code>{example.code}</code></pre>
      <CopyBtn key={example.code} text={example.code} label="复制示例（不含 Key）" />
    </> : <p role="status">{failure}</p>}
  </details>;
}
