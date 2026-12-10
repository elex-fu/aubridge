import type { AgentRow } from "./api";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";

interface ConfigExample {
  location: string;
  text: string;
}

function examples(id: string, endpoint: string): ConfigExample[] {
  const key = "替换为此应用的专属凭据";
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  switch (id) {
    case "claude-code":
      return [{ location: "在用户目录保存 aubridge-settings.json，再用 claude --settings ~/aubridge-settings.json 启动。",
        text: json({ model: "aubridge", env: { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_MODEL: "aubridge" } }) }];
    case "codex":
      return [{ location: "新建用户配置 ~/.codex/personal-bridge.config.toml，再用 codex --profile personal-bridge 启动。设置过 CODEX_HOME 时使用该目录。",
        text: `model = "aubridge"
model_provider = "personal-bridge"

[model_providers.personal-bridge]
name = "Aubridge"
base_url = "${endpoint}/v1"
experimental_bearer_token = "${key}"
wire_api = "responses"
supports_websockets = false` }];
    case "opencode":
      return [{ location: "将下列 provider 项合并到用户级 OpenCode 配置（通常在 ~/.config/opencode/opencode.json 或 opencode.jsonc），重启后在 /models 中选择 personal-bridge/aubridge。",
        text: json({ provider: { "personal-bridge": { name: "Aubridge", npm: "@ai-sdk/openai-compatible",
          options: { baseURL: endpoint + "/v1", apiKey: key }, models: { aubridge: { name: "Aubridge" } } } } }) }];
    case "gemini":
      return [
        { location: "合并到用户级 ~/.gemini/settings.json。", text: json({
          security: { auth: { selectedType: "gemini-api-key" } }, model: { name: "aubridge" },
          modelConfigs: { customAliases: { aubridge: { modelConfig: { model: "aubridge" } } } },
        }) },
        { location: "将以下两项保存至用户目录 ~/.gemini/.env，再启动 gemini。项目级 .env 可能遮蔽用户配置，可先在空目录发送一条消息。",
          text: `GOOGLE_GEMINI_BASE_URL=${endpoint}\nGEMINI_API_KEY=${key}` },
      ];
    default:
      return [];
  }
}

export function CliConnectionGuide({ agent, endpoint, onClose }: { agent: AgentRow; endpoint: string; onClose: () => void }) {
  return <Dialog label={`${agent.name} 手动配置`} onClose={onClose} className="modal-wide">
    <div className="modal-header"><h2>{agent.name} 手动配置</h2></div>
    <div className="modal-body">
      <p>先将示例复制到自己的用户配置文件。然后在「应用连接」中为 {agent.name} 新建一份凭据，用它替换示例中的占位文字并保存。</p>
      {examples(agent.id, endpoint).map(example => <section key={example.location}>
        <p>{example.location}</p><pre>{example.text}</pre><CopyBtn text={example.text} label="复制配置示例" />
      </section>)}
      <p>从该 CLI 发一条消息，再回应用连接卡查看来源和用量。停用这份凭据会阻止该 CLI 后续请求。</p>
    </div>
    <div className="modal-actions"><button className="ghost" onClick={onClose}>关闭</button></div>
  </Dialog>;
}
