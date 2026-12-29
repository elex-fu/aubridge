import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/connection-example-code.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  reportDiagnostics: true,
});
assert.deepEqual(compiled.diagnostics, []);
const { buildConnectionExample } = await import("data:text/javascript;base64," + Buffer.from(compiled.outputText).toString("base64"));
const endpoint = "http://127.0.0.1:3439";
const model = "provider/model'\"`printf EXPANDED`$(printf INJECTED)\n雪";
const key = "fixture-key-$()-not-a-real-credential";
const expected = {
  chat: { path: "/v1/chat/completions", auth: "authorization", value: "Bearer " + key },
  responses: { path: "/v1/responses", auth: "authorization", value: "Bearer " + key },
  anthropic: { path: "/v1/messages", auth: "x-api-key", value: key },
  gemini: { path: "/v1beta/models/" + encodeURIComponent(model) + ":generateContent", auth: "x-goog-api-key", value: key },
};

function checkRequest(protocol, request) {
  assert.equal(request.url, endpoint + expected[protocol].path);
  assert.equal(request.method, "POST");
  assert.equal(request.headers[expected[protocol].auth], expected[protocol].value);
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(Object.keys(request.headers).filter(name => ["authorization", "x-api-key", "x-goog-api-key"].includes(name)).length, 1);
  if (protocol === "gemini") {
    assert.equal(request.body.contents[0].parts[0].text, "Reply only HELLO.");
    assert.equal(request.body.generationConfig.maxOutputTokens, 32);
  } else {
    assert.equal(request.body.model, model, "model bytes must survive shell and Python parsing");
    if (protocol === "responses") {
      assert.equal(request.body.stream, true);
      assert.equal(request.body.store, false);
      assert.equal(request.body.input, "Reply only HELLO.");
    } else {
      assert.equal(request.body.messages[0].content, "Reply only HELLO.");
      assert.equal(request.body.max_tokens, 32);
    }
  }
  if (protocol === "anthropic") assert.equal(request.headers["anthropic-version"], "2023-06-01");
}

function curlRequest(output) {
  const { args, stdin } = JSON.parse(output);
  assert.equal(args[0], "-q", "user curl configuration must not add redirects or extra requests");
  assert.equal(args[args.indexOf("--noproxy") + 1], "*");
  assert.equal(args.includes("--location"), false);
  assert.equal(args.includes("--retry"), false);
  assert.equal(args.some(value => value.includes(key)), false, "credential must not enter curl argv");
  const headers = {};
  for (let i = 0; i < args.length; i++) if (args[i] === "--header") {
    const value = args[++i] === "@-" ? stdin.trimEnd() : args[i];
    const colon = value.indexOf(":");
    headers[value.slice(0, colon).toLowerCase()] = value.slice(colon + 1).trimStart();
  }
  return {
    url: args[args.indexOf("--url") + 1], method: args[args.indexOf("--request") + 1], headers,
    body: JSON.parse(args[args.indexOf("--data-binary") + 1]),
  };
}

// Capture the generated program's request at urllib's network boundary. No server or UI is started.
const pythonCapture = `
import io, json, os, sys, urllib.error, urllib.request
class Reply:
    status = 200
    def __init__(self): self.body = io.BytesIO(b"fixture reply\\n")
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self, size): return self.body.read(size)
class Opener:
    def open(self, req, timeout):
        assert timeout == 70
        print(json.dumps(dict(url=req.full_url, method=req.method,
            headers={k.lower():v for k,v in req.header_items()}, body=json.loads(req.data))), flush=True)
        if os.environ.get("TEST_TRANSPORT_ERROR"):
            raise urllib.error.URLError("synthetic response loss")
        return Reply()
def capture(*handlers):
    assert any(isinstance(h, urllib.request.ProxyHandler) and h.proxies == {} for h in handlers)
    assert any(isinstance(h, urllib.request.HTTPRedirectHandler) and
        h.redirect_request(None, None, 302, "", {}, "https://example.invalid/") is None for h in handlers)
    return Opener()
urllib.request.build_opener = capture
exec(compile(sys.stdin.read(), "connection-example.py", "exec"))
`;

for (const protocol of Object.keys(expected)) {
  test(`${protocol}: curl transmits one correctly escaped request in bash and zsh`, () => {
    const example = buildConnectionExample({ endpoint, model, protocol, language: "curl" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aub-example-"));
    try {
      fs.writeFileSync(path.join(dir, "curl"), "#!/usr/bin/python3\nimport json, sys\nprint(json.dumps(dict(args=sys.argv[1:], stdin=sys.stdin.read())))\n", { mode: 0o700 });
      for (const shell of ["/bin/bash", "/bin/zsh"].filter(file => fs.existsSync(file))) {
        const run = spawnSync(shell, ["-c", example.code], { env: { PATH: dir + ":/usr/bin:/bin", AUBRIDGE_API_KEY: key }, encoding: "utf8", timeout: 5000 });
        assert.equal(run.status, 0, run.stderr);
        checkRequest(protocol, curlRequest(run.stdout));
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${protocol}: Python uses environment credential and one correctly escaped request`, () => {
    const example = buildConnectionExample({ endpoint, model, protocol, language: "python" });
    const run = spawnSync("python3", ["-c", pythonCapture], {
      input: example.code, env: { ...process.env, AUBRIDGE_API_KEY: key }, encoding: "utf8", timeout: 5000,
    });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2, "exactly one request should be made");
    checkRequest(protocol, JSON.parse(lines[0]));
    assert.equal(lines[1], "fixture reply");
  });
}

test("missing credentials stop both examples before any request", () => {
  for (const language of ["curl", "python"]) {
    const code = buildConnectionExample({ endpoint, model, protocol: "chat", language }).code;
    const run = language === "curl"
      ? spawnSync("/bin/bash", ["-c", code], { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5000 })
      : spawnSync("python3", ["-c", pythonCapture], { input: code, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 5000 });
    assert.notEqual(run.status, 0);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /AUBRIDGE_API_KEY/);
  }
});

test("Python transport loss remains unconfirmed and never replays", () => {
  const code = buildConnectionExample({ endpoint, model, protocol: "responses", language: "python" }).code;
  const run = spawnSync("python3", ["-c", pythonCapture], {
    input: code, env: { ...process.env, AUBRIDGE_API_KEY: key, TEST_TRANSPORT_ERROR: "1" }, encoding: "utf8", timeout: 5000,
  });
  assert.notEqual(run.status, 0);
  assert.equal(run.stdout.trimEnd().split("\n").length, 1);
  assert.match(run.stderr, /尚未确认完成/);
});

test("only a local gateway origin can enter a copied request", () => {
  for (const invalid of ["https://example.com", "http://127.0.0.1:3439/v1", "http://user:pass@localhost", "http://localhost/?key=secret", "http://localhost/#fragment"]) {
    assert.throws(() => buildConnectionExample({ endpoint: invalid, model, protocol: "chat", language: "curl" }));
  }
  for (const valid of ["http://127.0.0.1:3439/", "http://localhost:3439", "http://[::1]:3439"]) {
    const example = buildConnectionExample({ endpoint: valid, model, protocol: "chat", language: "curl" });
    assert.equal(example.url, new URL(valid).origin + "/v1/chat/completions");
  }
  assert.throws(() => buildConnectionExample({ endpoint, model: " ", protocol: "chat", language: "curl" }));
});
