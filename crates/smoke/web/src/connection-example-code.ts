export type ConnectionProtocol = "chat" | "responses" | "anthropic" | "gemini";
export type ConnectionLanguage = "curl" | "python";

export const connectionProtocols: Record<ConnectionProtocol, string> = {
  chat: "OpenAI Chat Completions",
  responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Gemini generateContent",
};

export interface ConnectionExample {
  code: string;
  url: string;
  base: string;
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function loopbackOrigin(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("请重新读取本机网关地址后生成示例。");
  }
  return url.origin;
}

export function buildConnectionExample({ endpoint, model, protocol, language }: {
  endpoint: string; model: string; protocol: ConnectionProtocol; language: ConnectionLanguage;
}): ConnectionExample {
  const origin = loopbackOrigin(endpoint);
  if (!model.trim()) throw new Error("请先选择要在此应用中使用的模型。");
  const prompt = "Reply only HELLO.";
  const messages = [{ role: "user", content: prompt }];
  let base: string, url: string, body: object, auth: string;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  switch (protocol) {
    case "chat":
      base = origin + "/v1";
      url = base + "/chat/completions";
      body = { model, messages, max_tokens: 32, stream: false };
      auth = "Authorization";
      break;
    case "responses":
      base = origin + "/v1";
      url = base + "/responses";
      body = { model, input: prompt, max_output_tokens: 32, stream: true, store: false };
      auth = "Authorization";
      break;
    case "anthropic":
      base = origin;
      url = base + "/v1/messages";
      body = { model, messages, max_tokens: 32, stream: false };
      auth = "x-api-key";
      headers["anthropic-version"] = "2023-06-01";
      break;
    case "gemini":
      base = origin + "/v1beta";
      url = base + "/models/" + encodeURIComponent(model) + ":generateContent";
      body = { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 32 } };
      auth = "x-goog-api-key";
      break;
  }
  const payload = JSON.stringify(body);
  const prefix = auth === "Authorization" ? "Bearer " : "";
  let code: string;
  if (language === "curl") {
    // Feed the credential through stdin so it is not part of curl's process arguments.
    code = [
      ': "${AUBRIDGE_API_KEY:?请先设置 AUBRIDGE_API_KEY 为这份应用的 Key}"',
      `printf '%s\\n' "${auth}: ${prefix}$AUBRIDGE_API_KEY" | \\`,
      "  curl -q --silent --show-error --fail-with-body --no-buffer \\",
      "    --connect-timeout 5 --max-time 70 --noproxy '*' \\",
      "    --request POST --header @- \\",
      ...Object.entries(headers).map(([name, value]) => `    --header ${shellQuote(name + ": " + value)} \\`),
      `    --data-binary ${shellQuote(payload)} \\`,
      `    --url ${shellQuote(url)}`,
    ].join("\n");
  } else {
    // The explicit opener keeps a local credential off environment proxies and redirects.
    code = [
      "import os",
      "import sys",
      "import urllib.error",
      "import urllib.request",
      "",
      'key = os.environ.get("AUBRIDGE_API_KEY")',
      "if not key:",
      '    raise SystemExit("请先设置 AUBRIDGE_API_KEY 为这份应用的 Key")',
      "",
      "class NoRedirect(urllib.request.HTTPRedirectHandler):",
      "    def redirect_request(self, req, fp, code, msg, headers, newurl):",
      "        return None",
      "",
      `headers = ${JSON.stringify(headers)}`,
      `headers[${JSON.stringify(auth)}] = ${JSON.stringify(prefix)} + key`,
      `body = ${JSON.stringify(payload)}.encode("utf-8")`,
      `request = urllib.request.Request(${JSON.stringify(url)}, data=body, headers=headers, method="POST")`,
      "opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())",
      "try:",
      "    with opener.open(request, timeout=70) as response:",
      '        print(f"HTTP {response.status}", file=sys.stderr)',
      "        while chunk := response.read(4096):",
      "            sys.stdout.buffer.write(chunk)",
      "            sys.stdout.buffer.flush()",
      "except urllib.error.HTTPError as error:",
      "    sys.stderr.buffer.write(error.read())",
      '    raise SystemExit(f"\\nHTTP {error.code}；请查看这份应用的调用回执。")',
      "except (urllib.error.URLError, TimeoutError):",
      '    raise SystemExit("请求尚未确认完成；请先查看调用回执，避免重复发送。")',
    ].join("\n");
  }
  return { code, url, base };
}
