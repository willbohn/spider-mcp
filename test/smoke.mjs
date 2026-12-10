// Offline smoke test. Starts the built server over stdio, points it at a local
// stand-in for the Spider API, and checks the MCP handshake, the published
// tool schemas, one valid call and one invalid call. No network, no API key.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const EXPECTED_TOOLS = {
  spider_scrape: ["url"],
  spider_crawl: ["url"],
  spider_search: ["query"],
  spider_links: ["url"],
  spider_screenshot: ["url"],
  spider_transform: ["data", "return_format"],
};

const requests = [];
const api = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ url: "https://example.com", status: 200, content: "# Example" }]));
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const child = spawn(process.execPath, [entry], {
  env: { ...process.env, SPIDER_API_KEY: "smoke-test-key", SPIDER_API_BASE_URL: `http://127.0.0.1:${api.address().port}` },
  stdio: ["pipe", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (chunk) => (stderr += chunk));
const pending = new Map();
let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  }
});

let nextId = 1;
function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no reply to ${method}; server stderr: ${stderr.slice(0, 400)}`)), 15000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

try {
  const init = await call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
  assert.equal(init.result.serverInfo.name, "spider-mcp-server");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const { tools } = (await call("tools/list", {})).result;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), Object.keys(EXPECTED_TOOLS).sort());
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.deepEqual(tool.inputSchema.required, EXPECTED_TOOLS[tool.name], tool.name);
    for (const [name, property] of Object.entries(tool.inputSchema.properties)) {
      const where = `${tool.name}.${name}`;
      assert.ok(property.type || property.anyOf || property.enum, `${where} has no JSON Schema type`);
      assert.ok(property.description, `${where} has no description`);
      assert.ok(!("def" in property) && !("_def" in property), `${where} leaks validator internals`);
    }
  }

  const ok = await call("tools/call", { name: "spider_scrape", arguments: { url: "https://example.com", headers: { "x-test": "1" } } });
  assert.ok(!ok.error && !ok.result.isError, JSON.stringify(ok).slice(0, 300));
  assert.match(ok.result.content[0].text, /# Example/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "/scrape");
  assert.equal(requests[0].auth, "Bearer smoke-test-key");
  assert.deepEqual(requests[0].body, { url: "https://example.com", headers: { "x-test": "1" }, return_format: "markdown" });

  const bad = await call("tools/call", { name: "spider_scrape", arguments: { url: "not a url" } });
  assert.ok(bad.error || bad.result.isError, "an invalid URL was accepted");
  assert.equal(requests.length, 1, "an invalid call reached the API");

  console.log(`ok: ${tools.length} tools, ${tools.reduce((n, tool) => n + Object.keys(tool.inputSchema.properties).length, 0)} documented parameters`);
} finally {
  child.kill();
  api.close();
}
