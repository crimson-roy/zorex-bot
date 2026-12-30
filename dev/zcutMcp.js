"use strict";
// Z_Cut MCP server (Model Context Protocol, "streamable HTTP" transport, JSON responses, no server-initiated streams).
// Lives inside the Z_Cut bridge: every tool call becomes a job for the user's open editor tab, exactly like the REST routes.
// Address:  POST /api/zcut/mcp            with  Authorization: Bearer <link key>
//      or:  POST /api/zcut/mcp/<link key>   (for connector screens that only take a URL; treat that URL like a password)
const fs = require("node:fs");

const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_TEXT = 150000;                         // characters of text returned for one call
const MAX_IMAGE = 3 * 1024 * 1024;               // bytes of image sent inline (bigger images are returned as links only)

const INSTRUCTIONS = [
    "Z_Cut is a browser video editor (layers, keyframes, time remap, effects, masks). These tools drive the user's open editor tab.",
    "Start with zcut_help (commands, effects, properties, graph and curve tools) and zcut_state (layer and media ids; never guess ids).",
    "Edit with zcut_run. To check your work use zcut_snapshot (one frame), zcut_contact_sheet (a labelled grid of frames) and zcut_report (cut times and sound levels).",
    "If a name is wrong the error suggests the closest ones: read it and retry. The user's editor tab must stay open."
].join("\n");

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const RANGE = { type: "string", description: 'A time range such as "2.5-5" or "00:02-00:05" (seconds or timecode).' };

const TOOLS = [
    { name: "zcut_help", title: "Z_Cut guide", description: "Read this first. Markdown guide to every command, property, effect, preset, curve and graph tool, plus the current layers. Read-only.", schema: obj({}), annotations: { readOnlyHint: true } },
    { name: "zcut_state", title: "Project state", description: "The whole project as JSON: comp, playhead, layer ids with timing, effects and keyframes, and imported media ids. Read-only. Use ids from here; never guess them.", schema: obj({}), annotations: { readOnlyHint: true } },
    { name: "zcut_run", title: "Run editor commands", description: 'Edit the project. Give ONE of: command + args (e.g. {"command":"addKey","args":{"layer":"<id>","prop":"scale","time":1,"value":120}}), commands (a list of {command,args} run in order, stops at the first failure), or script (JavaScript using zcut.run). Command names and arguments are listed by zcut_help. Includes pre-composing layers (compile), keyframes and graph curves (getGraph, setKey, saveCurve), effects, masks, time remap, comp settings and undo.',
        schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, command: { type: "string", description: "A single command name." }, args: { type: "object", description: "Arguments for that command." }, commands: { type: "array", items: obj({ command: { type: "string" }, args: { type: "object" } }, ["command"]), description: "Several commands, run in order." }, script: { type: "string", description: "JavaScript using zcut.run(name, args), zcut.state(), log() and sleep()." } }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false } },
    { name: "zcut_snapshot", title: "Look at one frame", description: "Render one frame of the edit and return it as an image (and a link). Read-only. time defaults to the playhead.", schema: obj({ time: { description: 'Seconds, timecode or "45f".' } }), annotations: { readOnlyHint: true }, image: true },
    { name: "zcut_contact_sheet", title: "Contact sheet", description: "One image with evenly spaced, timecode-labelled frames of the edit, so you can see the whole thing at a glance. Default: whole comp, 8 frames. Read-only.", schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, range: RANGE, count: { type: "integer", minimum: 2, maximum: 16 }, columns: { type: "integer" }, tileWidth: { type: "integer" } }), annotations: { readOnlyHint: true }, image: true },
    { name: "zcut_report", title: "Cuts and sound report", description: "Facts about a range (max 120 s): cut times, markers and the mixed sound level (peak, loudness, clipping percentage, per-second values) with plain notes. Check this before saying the sound is fine. Read-only.", schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, range: RANGE }), annotations: { readOnlyHint: true } },
    { name: "zcut_short_render", title: "Short preview video", description: "Render only a short range (max 30 s) at small size to an MP4 and return its link. Only useful if you can watch video; otherwise use zcut_contact_sheet. Takes a while. Does not change the playhead or work area.", schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, range: RANGE, quality: { type: "string", enum: ["draft", "low", "medium", "full"] } }), annotations: { readOnlyHint: true } },
    { name: "zcut_render", title: "Render full video", description: "Export the whole work area to an MP4 in the editor and return a download link. Can take minutes.", schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, comp: { type: "string", description: "Comp id; default the open comp." } }), annotations: { readOnlyHint: true } },
    { name: "zcut_jobs", title: "Job history", description: "Check whether past commands, exports and renders actually finished. With no id: the recent jobs for this editor (newest first) with status (running, done, failed, lost), error, result and file links. With id: that one job. Use it after any call made with wait=false, or whenever a request timed out. Read-only.", schema: obj({ id: { type: "string", description: "A job id returned earlier." }, status: { type: "string", enum: ["queued", "running", "done", "failed", "lost"] }, limit: { type: "integer", minimum: 1, maximum: 50 } }), annotations: { readOnlyHint: true } },
    { name: "zcut_import", title: "Import media from a link", description: "Download a video, image or audio file from a direct link, import it and (by default) add it to the timeline.", schema: obj({ wait: { type: "boolean", description: "Set false to get a job id back at once, then check zcut_jobs. Use this for long jobs (renders), because a connection can time out." }, url: { type: "string" }, name: { type: "string" }, add: { type: "boolean", description: "Add to the timeline (default true)." }, at: { description: "Time to place it at." } }, ["url"]), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }
];

function createMcp(ctx) {
    const { session, online, enqueue, shapeReply, files, readBody, maxJson, cors, baseUrl, listJobs, getJob } = ctx;
    const toolList = TOOLS.map(t => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.schema, annotations: { openWorldHint: false, ...t.annotations } }));

    const text = s => ({ type: "text", text: String(s).length > MAX_TEXT ? String(s).slice(0, MAX_TEXT) + "\n…(cut: too long; ask for less)" : String(s) });
    function failure(message, extra) { return { content: [text(JSON.stringify({ ok: false, error: message, ...(extra || {}) }, null, 1))], isError: true }; }

    // the editor's reply -> MCP content (text JSON, plus the picture itself for snapshot/contact sheet)
    function pack(req, s, reply, tool) {
        const fileId = reply && reply.ok && reply.result && reply.result.__file;
        const shaped = shapeReply(req, s, reply), content = [];
        if (tool.name === "zcut_help" && shaped.ok && typeof shaped.result === "string") content.push(text(shaped.result));
        else content.push(text(JSON.stringify(shaped, null, 1)));
        const f = fileId && files.get(fileId);
        if (f && tool.image && /^image\//.test(f.type) && f.size <= MAX_IMAGE) { try { content.push({ type: "image", data: fs.readFileSync(f.path).toString("base64"), mimeType: f.type }); } catch { /* the link in the text still works */ } }
        else if (f && /^video\//.test(f.type) && shaped.result && shaped.result.url) content.push({ type: "resource_link", uri: shaped.result.url, name: f.name, mimeType: f.type });
        return { content, isError: !shaped.ok };
    }

    async function callTool(req, s, name, a) {
        const tool = TOOLS.find(t => t.name === name);
        if (!tool) return failure(`no such tool '${name}'`, { tools: TOOLS.map(t => t.name) });
        a = a && typeof a === "object" ? a : {};
        if (name === "zcut_jobs") {                                    // history works even when the editor is closed
            if (a.id) { const v = getJob(req, s, String(a.id)); return v ? { content: [text(JSON.stringify(v, null, 1))], isError: false } : failure("No such job (only the last 50 are kept). Call zcut_jobs with no id to list them."); }
            return { content: [text(JSON.stringify(listJobs(req, s, { status: a.status, limit: a.limit }), null, 1))], isError: false };
        }
        if (!online(s)) return failure("No Z_Cut editor is connected with this key. Open the editor on the website (/zcut), tap AI Link, and keep the tab open.");
        let reply, early = null;
        const go = (kind, payload) => { const pr = enqueue(s, kind, payload); if (a.wait === false) { early = { content: [text(JSON.stringify({ ok: true, jobId: pr.jobId, status: "running", next: "Call zcut_jobs with this id to see when it finishes, and for the file link." }, null, 1))], isError: false }; return null; } return pr; };
        switch (name) {
            case "zcut_help": reply = await go("help", {}); break;
            case "zcut_state": reply = await go("state", {}); break;
            case "zcut_run":
                if (typeof a.script === "string") reply = await go("script", { code: a.script });
                else if (Array.isArray(a.commands)) reply = await go("commands", { commands: a.commands });
                else if (typeof a.command === "string") reply = await go("run", { cmd: a.command, args: a.args || {} });
                else return failure("Give one of: command (+ args), commands, or script.");
                break;
            case "zcut_snapshot": reply = await go("snapshot", { time: a.time }); break;
            case "zcut_contact_sheet": reply = await go("contactsheet", { args: a }); break;
            case "zcut_report": reply = await go("report", { args: a }); break;
            case "zcut_short_render": reply = await go("shortrender", { args: a }); break;
            case "zcut_render": reply = await go("render", { comp: a.comp }); break;
            case "zcut_import": if (!a.url) return failure("url is required"); reply = await go("import", { url: String(a.url), name: a.name, at: a.at, add: a.add !== false }); break;
        }
        if (early) return early;
        return pack(req, s, reply, tool);
    }

    const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    async function rpc(req, s, m) {
        if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcError(m && m.id !== undefined ? m.id : null, -32600, "Invalid request");
        const isNote = m.id === undefined || m.id === null;
        if (isNote) return null;                                         // notifications (initialized, cancelled, …) need no reply
        switch (m.method) {
            case "initialize": {
                const want = m.params && m.params.protocolVersion;
                return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "zcut", title: "Z_Cut video editor", version: "1.0.0" }, instructions: INSTRUCTIONS } };
            }
            case "ping": return { jsonrpc: "2.0", id: m.id, result: {} };
            case "tools/list": return { jsonrpc: "2.0", id: m.id, result: { tools: toolList } };
            case "tools/call": {
                const p = m.params || {};
                if (typeof p.name !== "string") return rpcError(m.id, -32602, "params.name is required");
                try { return { jsonrpc: "2.0", id: m.id, result: await callTool(req, s, p.name, p.arguments) }; }
                catch (err) { return { jsonrpc: "2.0", id: m.id, result: failure("Z_Cut bridge error: " + err.message) }; }
            }
            case "resources/list": return { jsonrpc: "2.0", id: m.id, result: { resources: [] } };
            case "prompts/list": return { jsonrpc: "2.0", id: m.id, result: { prompts: [] } };
            default: return rpcError(m.id, -32601, "Method not found: " + m.method);
        }
    }

    // returns true when it handled the request
    async function handle(req, res, url, p) {
        const send = (code, body, extra = {}) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...cors(), "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Accept", ...extra }); res.end(body === undefined ? "" : JSON.stringify(body)); };
        const pathKey = p.length > "/api/zcut/mcp/".length && p.startsWith("/api/zcut/mcp/") ? p.slice("/api/zcut/mcp/".length).split("/")[0] : "";
        if (req.method === "OPTIONS") { send(204); return true; }
        if (req.method === "GET" || req.method === "DELETE") { send(405, { error: "This MCP endpoint takes POST (JSON-RPC)." }, { Allow: "POST, OPTIONS" }); return true; }
        if (req.method !== "POST") { send(405, { error: "Use POST." }, { Allow: "POST, OPTIONS" }); return true; }
        const h = /^Bearer\s+(\S+)/i.exec(req.headers.authorization || ""), key = pathKey || (h && h[1]) || req.headers["x-zcut-key"] || "";
        const s = session(key, false);
        if (!s) { send(401, { error: "Missing or unknown link key. Open Z_Cut, tap AI Link, and send the key as 'Authorization: Bearer <key>' (or put it in the URL after /api/zcut/mcp/)." }, { "WWW-Authenticate": 'Bearer realm="zcut"' }); return true; }
        let body; try { const t = await readBody(req, maxJson); body = JSON.parse(t); } catch (err) { send(err.status || 400, rpcError(null, -32700, "Parse error: body must be JSON")); return true; }
        if (Array.isArray(body)) {
            const out = (await Promise.all(body.map(m => rpc(req, s, m)))).filter(Boolean);
            if (!out.length) send(202); else send(200, out);
            return true;
        }
        const out = await rpc(req, s, body);
        if (!out) send(202); else send(200, out);
        return true;
    }
    return { handle, tools: TOOLS.map(t => t.name) };
}

module.exports = { createMcp, TOOLS };
