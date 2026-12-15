// Synthetic catalog for the real add-source filter. No external model or price claims.
export const corpus = [
  ["anthropic/claude-sonnet-4-5","Sonnet 工作版"],
  ["anthropic/claude-sonnet-4-5-20250929","Sonnet 九月快照"],
  ["claude-opus-4-1","Opus 4.1"], ["claude-haiku-4-5","Haiku 4.5"],
  ["openai/gpt-4.1-mini","GPT 4.1 Mini"], ["openai/gpt-4.1","GPT 4.1"],
  ["openai/gpt-4.1-nano","GPT 4.1 Nano"], ["gpt-4o-2024-08-06","Pinned August"], ["gpt-4o","GPT 4o"],
  ["gpt-5.1-codex-max","Code Max"], ["gpt-5.1-codex","Code regular"],
  ["deepseek/deepseek-v3.1","DeepSeek V3.1"], ["deepseek/deepseek-v3.1:free","DeepSeek V3.1 免费"],
  ["deepseek/deepseek-r1","推理旗舰"], ["gemini-2.5-pro","长文专业版"], ["gemini-2.5-flash","极速版"],
  ["google/gemini-2.0-flash","Gemini 2.0 Flash"], ["qwen/qwen3-32b","通义 32B"],
  ["qwen/qwen3-30b-a3b","通义混合专家"], ["qwen3-coder-480b-a35b","代码大模型"],
  ["GLM-4.7-Flash","智谱轻量版"], ["glm-4.7","智谱通用版"], ["kimi-k2-0905","Kimi 九月版"],
  ["kimi-k2-thinking","深度思考"], ["moonshot-v1-8k","Moonshot 8K"],
  ["moonshot-v1-128k","Moonshot 128K"], ["vendor-a/mistral-small","Mistral Small"],
  ["vendor-b/mistral-small","Mistral Small"], ["edge/relay-1.0","Relay 1.0"],
  ["edge/relay-1-0","Relay 1.0"], ["example/chat:batch","Chat Batch"],
  ["example/chat:free","Chat Free"], ["foo/bar/baz-xl","Baz XL"],
  ["早春/写作-标准","中文写作"], ["text-embedding-3-small","Embedding"], ["rerank-v3.5","排序模型"],
  ["org/engine-1","One"], ["org/engine-10","Ten"], ["org/engine-1-mini","Small one"],
  ["claude-3-5-sonnet-20241022","Sonnet 十月快照"],
  ["vendor-x/chat-stable","Chat Stable"], ["llama-3.3-70b-instruct","Llama 70B"],
  ["together/llama-3.1-8b-instruct:free","Small variant"], ["vendor-preview/model-a-preview","预览版"],
  ["zero/test-v1","试验引擎"], ["zoo/chat:latest","Local Chat"]
].map(([id,name])=>({id,name}));
// A named target means the exact ID must rank first. Multiple valid answers
// must remain reviewable. A miss must never become an automatic selection.
export const targets = [
  ...[0,2,5,7,8,10,11,13,15,22,31,33,36,39,42,45].map(n=>["exact",corpus[n].id,corpus[n].id]),
  ["shape","Claude Sonnet 4.5","anthropic/claude-sonnet-4-5"],
  ["shape","ANTHROPIC/Claude_Sonnet_4.5","anthropic/claude-sonnet-4-5"],
  ["shape","Claude-Opus-4.1","claude-opus-4-1"],
  ["shape","Claude Haiku 4.5","claude-haiku-4-5"],
  ["shape","gpt 4.1 mini","openai/gpt-4.1-mini"],
  ["shape","ＧＰＴ－４．１","openai/gpt-4.1"],
  ["shape","gpt_4_1_nano","openai/gpt-4.1-nano"],
  ["shape","ＧＰＴ ４ｏ","gpt-4o"],
  ["shape","gpt-5-1-codex","gpt-5.1-codex"],
  ["shape","GPT 5.1 Codex Max","gpt-5.1-codex-max"],
  ["shape","DeepSeek V3p1","deepseek/deepseek-v3.1"],
  ["shape","Deepseek_V3-1:free","deepseek/deepseek-v3.1:free"],
  ["shape","deepseek r1","deepseek/deepseek-r1"],
  ["shape","Gemini 2-5 Pro","gemini-2.5-pro"],
  ["shape","Gemini_2.5_Flash","gemini-2.5-flash"],
  ["shape","google/Gemini 2.0 Flash","google/gemini-2.0-flash"],
  ["shape","qwen3 30b a3b","qwen/qwen3-30b-a3b"],
  ["shape","Qwen3_Coder_480B_A35B","qwen3-coder-480b-a35b"],
  ["shape","GLM 4.7 Flash","GLM-4.7-Flash"],
  ["shape","Kimi K2 Thinking","kimi-k2-thinking"],
  ["shape","MOONSHOT V1 128K","moonshot-v1-128k"],
  ["shape","Foo/Bar/Baz XL","foo/bar/baz-xl"],
  ["shape","早春/写作 标准","早春/写作-标准"],
  ["shape","Llama-3-3-70B-Instruct","llama-3.3-70b-instruct"],
  ["shape","Rerank v3.5","rerank-v3.5"],
  ["shape","vendor-a/Mistral Small","vendor-a/mistral-small"],
  ...[0,1,13,14,18,20,21,22,32,35].map(n=>["label",corpus[n].name,corpus[n].id])
];
export const uncertain = [
  ["mistral-small",["vendor-a/mistral-small","vendor-b/mistral-small"]],
  ["edge/relay 1.0",["edge/relay-1.0","edge/relay-1-0"]],
  ["example/chat",["example/chat:batch","example/chat:free"]],
  ["moonshot-v1",["moonshot-v1-8k","moonshot-v1-128k"]],
  ["qwen3",["qwen/qwen3-32b","qwen/qwen3-30b-a3b"]],
  ["gemini 2.5",["gemini-2.5-pro","gemini-2.5-flash"]]
];
export const absent = ["unknown/gpt-4.1","gpt-4.10","glm-4.7:free","kimi-k2-1212",
  "openai/gpt-4.1:batch","gpt-4o-2025-08-06","gemini-2.5-ultra","claude-haiku-4-5-thinking",
  "vendor-z/mistral-small","deepseek-r1:free","qwen3-320b","foo/not-a-model"];
