// vaultcraft MCP server: stateless Streamable HTTP, no auth, no storage.
// Tools only compute and return. Request bodies are never logged or kept: usage logging writes
// only the JSON-RPC method, tool name, client name/version and HTTP status.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { auditVault, formatReport } from "./audit.js";
import { VAULT_TYPES, folderList, vaultConfigFiles } from "./config.js";

const PORT = Number(process.env.PORT ?? 8787);
const CHALLENGE = process.env.OPENAI_APPS_CHALLENGE ?? "";
const MAX_BODY = 4 * 1024 * 1024;
// All ChatGPT and Codex users reach the server through a few OpenAI addresses, so the limit
// is one window for everyone: it protects the host, not a per-user quota.
const RATE_LIMIT = Number(process.env.RATE_LIMIT ?? 600); // requests per minute, all clients
let bucket = { minute: -1, count: 0 };

function rateLimited() {
  const minute = Math.floor(Date.now() / 60_000);
  if (bucket.minute !== minute) bucket = { minute, count: 0 };
  return ++bucket.count > RATE_LIMIT;
}
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version;

const TEMPLATE_KINDS = ["concept", "lecture", "lecture-golden", "lab", "bridge"];
const TEMPLATES = Object.fromEntries(
  TEMPLATE_KINDS.map((k) => [k, readFileSync(new URL(`../templates/${k}.md`, import.meta.url), "utf8")]),
);

// Models sometimes send a type the skill mentions but the server has no settings for
// (reference, teaching) or a template name in another spelling. Map those to the nearest
// supported value instead of failing; the JSON schema keeps the reviewed enums.
const VAULT_TYPE_ALIASES = { reference: "work", teaching: "studies", study: "studies", school: "studies" };
const TEMPLATE_ALIASES = { golden: "lecture-golden", "lecture-walkthrough": "lecture-golden", walkthrough: "lecture-golden" };

function normalize(value) {
  return typeof value === "string" ? value.trim().toLowerCase().replace(/[\s_]+/g, "-") : value;
}

function pick(allowed, aliases, fallback) {
  return (value) => {
    const v = normalize(value);
    if (allowed.includes(v)) return v;
    return aliases[v] ?? fallback;
  };
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true };

function buildServer() {
  const server = new McpServer(
    { name: "vaultcraft", version: VERSION },
    {
      instructions:
        "Tools for building Obsidian study, work and research vaults with the vaultcraft skill. "
        + "Call get_vault_config once when starting a new vault, get_note_template before writing a note type, "
        + "and check_vault on the finished notes before handing the vault to the user.",
    },
  );

  server.registerTool(
    "get_vault_config",
    {
      title: "Get Obsidian vault settings",
      description:
        "Returns the .obsidian settings files for a new vault of the given type: graph colours per folder, "
        + "hover previews, core plugins and the callout and concept-card CSS snippets, plus the folder list. "
        + "Use when creating a new vault. Do not use on an existing vault, whose settings belong to the user.",
      inputSchema: {
        vault_type: z.preprocess(pick(VAULT_TYPES, VAULT_TYPE_ALIASES, "studies"), z.enum(VAULT_TYPES)).describe("Kind of vault: studies, work, research or personal."),
        spellcheck_language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/).default("en-US")
          .describe("Spellcheck language code for the notes, for example en-US or pl."),
      },
      annotations: READ_ONLY,
    },
    async ({ vault_type, spellcheck_language }) => {
      const files = vaultConfigFiles(vault_type, spellcheck_language);
      const folders = folderList(vault_type);
      return {
        content: [{ type: "text", text: `Settings for a ${vault_type} vault: ${files.map((f) => f.path).join(", ")}. Folders: ${folders.join(", ")}.` }],
        structuredContent: { vault_type, folders, files },
      };
    },
  );

  server.registerTool(
    "get_note_template",
    {
      title: "Get a vaultcraft note template",
      description:
        "Returns the Markdown template vaultcraft uses for one note type: concept (atomic note with a hover "
        + "definition), lecture, lecture-golden (detailed lecture walkthrough), lab, or bridge (link between two courses).",
      inputSchema: { kind: z.preprocess(pick(TEMPLATE_KINDS, TEMPLATE_ALIASES, "concept"), z.enum(TEMPLATE_KINDS)).describe("Which note template to return.") },
      annotations: READ_ONLY,
    },
    async ({ kind }) => ({
      content: [{ type: "text", text: TEMPLATES[kind] }],
      structuredContent: { kind, template: TEMPLATES[kind] },
    }),
  );

  server.registerTool(
    "check_vault",
    {
      title: "Check a vault for broken links and gaps",
      description:
        "Checks Markdown notes the way Obsidian resolves them: broken [[wikilinks]] with a suggested fix, notes "
        + "nothing links to, concept notes without a definition callout or example, definitions too long for the "
        + "hover preview, and lectures that do not list their concepts. Pass the notes you wrote in this "
        + "conversation. Read-only: returns a report and changes nothing.",
      inputSchema: {
        notes: z.array(z.object({
          path: z.string().min(1).max(300).describe("Path inside the vault, for example Concepts/TF-IDF.md."),
          content: z.string().max(200_000).describe("Full Markdown of the note."),
        })).min(1).max(1000),
        attachments: z.array(z.string().max(300)).max(2000).default([])
          .describe("Paths of PDFs and images in the vault, so embeds of them are not reported as broken."),
      },
      annotations: READ_ONLY,
    },
    async ({ notes, attachments }) => {
      const result = auditVault(notes, attachments);
      return { content: [{ type: "text", text: formatReport(result) }], structuredContent: result };
    },
  );

  return server;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Untrusted strings reach the log, so keep them to one short token.
const token = (v) => String(v ?? "").replace(/[^\w./@-]+/g, "_").slice(0, 60);

/** Short reason for a failed call: the error code or the first words of the error text. */
function failure(reply) {
  try {
    const r = JSON.parse(reply);
    if (r.error) return `rpc_${token(r.error.code)}`;
    if (!r.result?.isError) return "";
    const text = r.result.content?.[0]?.text ?? "";
    const kind = /validation/i.test(text) ? "invalid_input" : "tool_error";
    const field = text.match(/ at ([\w.[\]]+)\s*$/)?.[1];
    return field ? `${kind}:${token(field)}` : kind;
  } catch {
    return "";
  }
}

function usageLine(msg, status, reply = "") {
  const m = Array.isArray(msg) ? msg[0] : msg;
  const method = token(m?.method);
  let extra = method === "tools/call" ? token(m.params?.name)
    : method === "initialize" ? `${token(m.params?.clientInfo?.name)}/${token(m.params?.clientInfo?.version)}`
    : "";
  const failed = method === "tools/call" ? failure(reply) : "";
  if (failed) extra += ` error ${failed}`;
  return `mcp ${status} ${method}${extra ? ` ${extra}` : ""}\n`;
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function handleMcp(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  }
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    return sendJson(res, err.status ?? 400, { jsonrpc: "2.0", error: { code: -32700, message: err.message }, id: null });
  }
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // Keep the reply only to classify a failure in the usage line; it is never logged itself.
  let reply = "";
  const keep = (chunk) => {
    if (chunk && typeof chunk !== "function" && reply.length < 4096) reply += Buffer.from(chunk).toString("utf8").slice(0, 4096);
  };
  const write = res.write.bind(res);
  const end = res.end.bind(res);
  res.write = (chunk, ...rest) => { keep(chunk); return write(chunk, ...rest); };
  res.end = (chunk, ...rest) => { keep(chunk); return end(chunk, ...rest); };
  res.on("close", () => {
    process.stdout.write(usageLine(body, res.statusCode, reply));
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const httpServer = createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  try {
    if (path === "/mcp") {
      if (rateLimited()) return sendJson(res, 429, { jsonrpc: "2.0", error: { code: -32000, message: "Too many requests" }, id: null });
      return await handleMcp(req, res);
    }
    if (path === "/.well-known/openai-apps-challenge" && CHALLENGE) {
      return res.writeHead(200, { "content-type": "text/plain" }).end(CHALLENGE);
    }
    if (path === "/healthz") return res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    if (path === "/") {
      res.writeHead(302, { location: "https://github.com/MikolajSapek/vaultcraft" });
      return res.end();
    }
    sendJson(res, 404, { error: "Not found" });
  } catch {
    // No request details in logs: they can contain the user's notes.
    process.stderr.write(`request failed: ${req.method} ${path}\n`);
    if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
  }
});

httpServer.listen(PORT, () => process.stdout.write(`vaultcraft MCP ${VERSION} on :${PORT}/mcp\n`));
