"use strict";
// Z_Cut bridge: serves the editor page and lets outside AIs (ChatGPT, Claude, scripts, the zcut CLI) drive an open editor tab.
// Flow: the editor tab long-polls this server for jobs → runs them in the browser → posts the result back → the caller gets it.
// Auth: every editor tab has a secret "link key". Callers send it as  Authorization: Bearer <key>.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { createMcp } = require("./zcutMcp");

const MAX_JSON = 2 * 1024 * 1024;
const MAX_UPLOAD = 1024 * 1024 * 1024;               // 1 GB per file
const FILE_TTL_MS = 12 * 60 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;
const POLL_WAIT_MS = 25000;
const MAX_JOBS = 50;
const ONLINE_MS = 40000;
const JOB_TIMEOUT = { shortrender: 15 * 60 * 1000, contactsheet: 5 * 60 * 1000, report: 5 * 60 * 1000, render: 30 * 60 * 1000, import: 10 * 60 * 1000, default: 3 * 60 * 1000 };

const JOB_KINDS = new Set(["run", "commands", "script", "state", "help", "import", "render", "snapshot"]);

function createZcutBridge(options = {}) {
    const htmlPath = options.htmlPath || path.join(__dirname, "zcut.html");
    const filesDir = options.filesDir || path.join(os.tmpdir(), "zcut-files");
    const publicBase = options.publicBase || process.env.ZCUT_PUBLIC_URL || "";
    fs.mkdirSync(filesDir, { recursive: true });
    const sessions = new Map();                      // key -> { key, created, lastSeen, queue: [], waiters: [], pending: Map(jobId -> {resolve, timer}) }
    const files = new Map();                         // fileId -> { path, name, type, session, created }

    // keys, file records and job history survive a server restart (rendered files stay on disk)
    const stateFile = options.stateFile || process.env.ZCUT_STATE_FILE || path.join(filesDir, "_state.json");
    let saveTimer = null;
    function saveState() {
        if (saveTimer) return;
        saveTimer = setTimeout(() => {
            saveTimer = null;
            try {
                const out = { v: 1, sessions: [...sessions.values()].map(x => ({ key: x.key, created: x.created, jobs: x.jobs.slice(-MAX_JOBS) })), files: [...files].map(([id, f]) => ({ id, ...f })) };
                const tmp = stateFile + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(out)); fs.renameSync(tmp, stateFile);
            } catch { /* history is a convenience; never break a request over it */ }
        }, 800);
        if (saveTimer.unref) saveTimer.unref();
    }
    function loadState() {
        let d; try { d = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return; }
        for (const x of d.sessions || []) {
            if (!/^[a-f0-9]{32,64}$/.test(x.key || "")) continue;
            const jobs = (x.jobs || []).map(j => j.status === "queued" || j.status === "running" ? { ...j, status: "lost", finishedAt: Date.now(), error: "The server restarted before this finished. It may still have finished in the editor: check the Render Queue. If the editor reports it later, this entry updates." } : j);
            sessions.set(x.key, { key: x.key, created: x.created || Date.now(), lastSeen: 0, queue: [], waiters: [], pending: new Map(), jobs });
        }
        for (const f of d.files || []) if (f && f.id && f.path && fs.existsSync(f.path)) { const { id, ...rest } = f; files.set(id, rest); }
    }
    loadState();

    const now = () => Date.now();
    const rid = (n = 16) => crypto.randomBytes(n).toString("hex");
    const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...cors() }); res.end(JSON.stringify(body, null, 1)); };
    const cors = () => ({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Filename", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" });
    const baseUrl = req => publicBase.replace(/\/$/, "") || ((req.headers["x-forwarded-proto"] || "http").split(",")[0].trim() + "://" + (req.headers["x-forwarded-host"] || req.headers.host || "localhost"));

    function readBody(req, max, asText = true) {
        return new Promise((resolve, reject) => {
            let size = 0; const chunks = [];
            req.on("data", c => { size += c.length; if (size > max) { reject(Object.assign(new Error("Body too large"), { status: 413 })); req.destroy(); return; } chunks.push(c); });
            req.on("end", () => { const b = Buffer.concat(chunks); resolve(asText ? b.toString("utf8") : b); });
            req.on("error", reject);
        });
    }
    async function readJson(req) { const t = await readBody(req, MAX_JSON); if (!t.trim()) return {}; try { return JSON.parse(t); } catch { throw Object.assign(new Error("Body must be JSON"), { status: 400 }); } }

    function keyOf(req, url) {
        const h = req.headers.authorization || ""; const m = /^Bearer\s+(\S+)/i.exec(h);
        return (m && m[1]) || req.headers["x-zcut-key"] || url.searchParams.get("key") || "";
    }
    function session(key, create = false) {
        if (!/^[a-f0-9]{32,64}$/.test(key || "")) return null;
        let s = sessions.get(key);
        if (!s && create) {
            if (sessions.size >= MAX_SESSIONS) { const oldest = [...sessions.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]; if (oldest) dropSession(oldest.key); }
            s = { key, created: now(), lastSeen: 0, queue: [], waiters: [], pending: new Map(), jobs: [] }; sessions.set(key, s); saveState();
        }
        return s || null;
    }
    function dropSession(key) { const s = sessions.get(key); if (!s) return; for (const w of s.waiters) { clearTimeout(w.timer); w.done(null); } for (const p of s.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: "The editor session ended." }); } sessions.delete(key); saveState(); }
    const online = s => !!s && now() - s.lastSeen < ONLINE_MS;

    // ---- job history ----
    const labelOf = (kind, payload) => {
        const a = payload.args || {};
        if (kind === "run") return "run " + payload.cmd;
        if (kind === "commands") return "commands (" + (payload.commands || []).length + ")";
        if (kind === "shortrender" || kind === "contactsheet" || kind === "report") return kind + (a.range ? " " + a.range : a.start !== undefined ? " " + a.start + "-" + a.end : "");
        if (kind === "import") return "import " + String(payload.url || "").slice(0, 60);
        return kind;
    };
    const mark = (s, id, patch) => { const h = s.jobs.find(j => j.id === id); if (h) Object.assign(h, patch); return h; };
    function summarise(kind, reply) {
        const ok = !!(reply && reply.ok), patch = { status: ok ? "done" : "failed", ok, finishedAt: now() };
        if (!ok) { patch.error = String((reply && reply.error) || "failed").slice(0, 400); if (reply && reply.did_you_mean) patch.did_you_mean = reply.did_you_mean; }
        const r = reply && reply.result;
        if (ok && r !== undefined && kind !== "state" && kind !== "help") {
            if (r && r.__file) { const { __file, ...rest } = r; patch.fileId = __file; patch.result = rest; }
            else { const t = JSON.stringify(r); patch.result = t && t.length <= 4000 ? r : { note: "result too large to keep here" }; }
        }
        return patch;
    }
    const jobView = (req, h) => { const { fileId, ...v } = h; if (fileId) { if (files.has(fileId)) v.url = fileUrl(req, fileId); else { v.url = null; v.note = "the file has expired (files are kept for 12 hours)"; } } v.ageSeconds = Math.round((now() - h.queuedAt) / 1000); return v; };
    const listJobs = (req, s, o = {}) => { let list = s.jobs.slice().reverse(); if (o.status) list = list.filter(j => j.status === o.status); if (o.kind) list = list.filter(j => j.kind === o.kind); return { jobs: list.slice(0, Math.min(MAX_JOBS, Math.max(1, +o.limit || 20))).map(h => jobView(req, h)), running: s.jobs.filter(j => j.status === "running" || j.status === "queued").length }; };
    const getJob = (req, s, id) => { const h = s.jobs.find(j => j.id === id); return h ? jobView(req, h) : null; };

    // caller → job → editor
    function enqueue(s, kind, payload) {
        const job = { id: rid(8), kind, ...payload, queued: now() };
        s.jobs.push({ id: job.id, kind, label: labelOf(kind, payload), status: "queued", queuedAt: now() }); while (s.jobs.length > MAX_JOBS) s.jobs.shift(); saveState();
        const p = new Promise(resolve => {
            const done = reply => { mark(s, job.id, summarise(kind, reply)); saveState(); resolve(reply); };
            const timer = setTimeout(() => { s.pending.delete(job.id); s.queue = s.queue.filter(j => j.id !== job.id); done({ ok: false, error: "Timed out waiting for the editor. Is the Z_Cut tab open with this link key?" }); }, JOB_TIMEOUT[kind] || JOB_TIMEOUT.default); if (timer.unref) timer.unref();
            s.pending.set(job.id, { resolve: done, timer });
            const w = s.waiters.shift();
            if (w) { clearTimeout(w.timer); mark(s, job.id, { status: "running", startedAt: now() }); w.done(job); } else s.queue.push(job);
        });
        p.jobId = job.id; return p;
    }
    function nextJob(s, waitMs) {
        s.lastSeen = now();
        if (s.queue.length) { const j = s.queue.shift(); mark(s, j.id, { status: "running", startedAt: now() }); saveState(); return Promise.resolve(j); }
        return new Promise(resolve => { const w = { done: resolve, timer: setTimeout(() => { s.waiters = s.waiters.filter(x => x !== w); resolve(null); }, waitMs) }; s.waiters.push(w); });
    }

    function saveFile(s, name, buf, type) {
        const id = rid(16), safe = String(name || "file").replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file", p = path.join(filesDir, id + "-" + safe);
        fs.writeFileSync(p, buf); saveState(); files.set(id, { path: p, name: safe, type: type || guessType(safe), session: s.key, created: now(), size: buf.length });
        return id;
    }
    const guessType = n => ({ mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", json: "application/json" }[(n.split(".").pop() || "").toLowerCase()] || "application/octet-stream");
    const fileUrl = (req, id) => baseUrl(req) + "/api/zcut/files/" + id + "/" + encodeURIComponent(files.get(id).name);

    function cleanup() {
        const t = now();
        for (const [id, f] of files) if (t - f.created > FILE_TTL_MS) { try { fs.unlinkSync(f.path); } catch {} files.delete(id); saveState(); }
        for (const [k, s] of sessions) if (!s.pending.size && t - Math.max(s.created, s.lastSeen) > SESSION_TTL_MS) dropSession(k);
    }
    const sweeper = setInterval(cleanup, 10 * 60 * 1000); sweeper.unref && sweeper.unref();

    function serveFile(res, req, f) {
        const st = fs.statSync(f.path), range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
        const head = { "Content-Type": f.type, "Accept-Ranges": "bytes", "Content-Disposition": `inline; filename="${f.name}"`, "Cache-Control": "private, max-age=3600", ...cors() };
        if (range) { const a = range[1] ? +range[1] : 0, b = range[2] ? +range[2] : st.size - 1; res.writeHead(206, { ...head, "Content-Range": `bytes ${a}-${b}/${st.size}`, "Content-Length": b - a + 1 }); fs.createReadStream(f.path, { start: a, end: b }).pipe(res); }
        else { res.writeHead(200, { ...head, "Content-Length": st.size }); fs.createReadStream(f.path).pipe(res); }
    }

    // turn the editor's raw reply into what the caller gets (render/snapshot files become download links)
    function shapeReply(req, s, reply) {
        if (reply && reply.ok && reply.result && reply.result.__file) { const id = reply.result.__file; if (files.has(id)) { const r = { ...reply.result }; delete r.__file; r.url = fileUrl(req, id); reply = { ...reply, result: r }; } }
        return reply;
    }

    // send the editor's answer, or (body.async === true) answer at once with a job id the caller can poll
    async function sendJob(res, req, s, b, promise, shape = true) {
        if (b && b.async === true) { json(res, 202, { ok: true, jobId: promise.jobId, status: "running", poll: baseUrl(req) + "/api/zcut/jobs/" + promise.jobId, note: "Check GET /api/zcut/jobs/<jobId> until status is done or failed." }); return; }
        const r = await promise; json(res, r.ok ? 200 : 422, shape ? shapeReply(req, s, r) : r);
    }
    const mcp = createMcp({ session, online, enqueue, shapeReply, files, readBody, maxJson: MAX_JSON, cors, baseUrl, listJobs, getJob });

    async function handle(req, res, url) {
        const p = url.pathname;
        if (!(p === "/zcut" || p === "/zcut/" || p === "/editor" || p.startsWith("/api/zcut"))) return false;
        try {
            if (req.method === "OPTIONS") { res.writeHead(204, cors()); res.end(); return true; }
            if (req.method === "GET" && (p === "/zcut" || p === "/zcut/" || p === "/editor")) {
                const html = fs.readFileSync(htmlPath);
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" }); res.end(html); return true;
            }
            if (p === "/api/zcut/mcp" || p.startsWith("/api/zcut/mcp/")) { await mcp.handle(req, res, url, p); return true; }
            if (p === "/api/zcut/ping") { json(res, 200, { ok: true, service: "zcut", version: 1 }); return true; }
            if (req.method === "GET" && p === "/api/zcut/openapi.json") { json(res, 200, openapi(baseUrl(req))); return true; }
            if (req.method === "GET" && p === "/api/zcut/guide") { res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", ...cors() }); res.end(GUIDE(baseUrl(req))); return true; }
            const fm = /^\/api\/zcut\/files\/([a-f0-9]{32})(?:\/.*)?$/.exec(p);
            if (req.method === "GET" && fm) { const f = files.get(fm[1]); if (!f || !fs.existsSync(f.path)) { json(res, 404, { error: "File not found or expired" }); return true; } serveFile(res, req, f); return true; }

            // the editor tab: new key, poll for jobs, post results, upload renders
            if (req.method === "POST" && p === "/api/zcut/link") { const key = rid(16); session(key, true); json(res, 200, { key }); return true; }
            if (p === "/api/zcut/busy") {            // for deploy scripts on this machine only: is any job running?
                const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress) && !req.headers["x-forwarded-for"];
                if (!local) { json(res, 404, { error: "Unknown Z_Cut API route." }); return true; }
                let pending = 0; const running = []; for (const x of sessions.values()) { pending += x.pending.size; for (const j of x.jobs) if (j.status === "running" || j.status === "queued") running.push({ kind: j.kind, label: j.label, status: j.status, ageSeconds: Math.round((now() - j.queuedAt) / 1000) }); }
                json(res, 200, { pending, running }); return true;
            }
            const key = keyOf(req, url), s = session(key, p === "/api/zcut/editor/next" || p === "/api/zcut/editor/ping");
            if (!s) { json(res, 401, { error: "Missing or unknown link key. Open the Z_Cut editor, tap AI Link, and send the key as 'Authorization: Bearer <key>'." }); return true; }

            if (req.method === "GET" && p === "/api/zcut/editor/next") { const job = await nextJob(s, Math.min(POLL_WAIT_MS, +(url.searchParams.get("wait") || 25) * 1000)); if (res.writableEnded) return true; json(res, 200, { job }); return true; }
            if (req.method === "POST" && p === "/api/zcut/editor/done") { const b = await readJson(req), pend = s.pending.get(b.id); if (pend) { clearTimeout(pend.timer); s.pending.delete(b.id); pend.resolve({ ok: !!b.ok, result: b.result, error: b.error, ...(Array.isArray(b.did_you_mean) ? { did_you_mean: b.did_you_mean.slice(0, 5).map(x => String(x).slice(0, 80)), check_with: "help" } : {}), log: b.log }); } else { const h = s.jobs.find(j => j.id === b.id); if (h && h.status !== "done") { Object.assign(h, summarise(h.kind, { ok: !!b.ok, result: b.result, error: b.error }), { late: true }); saveState(); } } s.lastSeen = now(); json(res, 200, { ok: true, delivered: !!pend }); return true; }
            if (req.method === "POST" && p === "/api/zcut/editor/ping") { s.lastSeen = now(); json(res, 200, { ok: true, pending: s.pending.size }); return true; }
            if (req.method === "POST" && (p === "/api/zcut/editor/file" || p === "/api/zcut/upload")) {
                const name = url.searchParams.get("name") || req.headers["x-filename"] || "upload.bin", buf = await readBody(req, MAX_UPLOAD, false);
                if (!buf.length) { json(res, 400, { error: "Empty upload" }); return true; }
                const id = saveFile(s, name, buf, req.headers["content-type"] && !/json|form|octet-stream/.test(req.headers["content-type"]) ? req.headers["content-type"] : undefined);
                if (p === "/api/zcut/editor/file") { json(res, 200, { file: id, url: fileUrl(req, id) }); return true; }
                // a caller uploaded media: hand it to the editor to import
                if (url.searchParams.get("import") === "0") { json(res, 200, { ok: true, url: fileUrl(req, id) }); return true; }
                if (!online(s)) { json(res, 409, { error: "Uploaded, but no editor is connected with this key, so it can't be imported yet.", url: fileUrl(req, id) }); return true; }
                json(res, 200, shapeReply(req, s, await enqueue(s, "import", { url: fileUrl(req, id), name: files.get(id).name, at: url.searchParams.get("at") || undefined, add: url.searchParams.get("add") !== "0" }))); return true;
            }

            // callers (AI / CLI)
            if (req.method === "GET" && p === "/api/zcut/status") { json(res, 200, { connected: online(s), lastSeenSecondsAgo: s.lastSeen ? Math.round((now() - s.lastSeen) / 1000) : null, queued: s.queue.length, running: s.pending.size, runningJobs: s.jobs.filter(j => j.status === "running" || j.status === "queued").map(j => ({ id: j.id, label: j.label, status: j.status })) }); return true; }
            if (req.method === "GET" && p === "/api/zcut/jobs") { json(res, 200, listJobs(req, s, { limit: url.searchParams.get("limit"), status: url.searchParams.get("status"), kind: url.searchParams.get("kind") })); return true; }
            const jm = /^\/api\/zcut\/jobs\/([a-f0-9]{16})$/.exec(p);
            if (req.method === "GET" && jm) { const v = getJob(req, s, jm[1]); if (!v) { json(res, 404, { error: "No such job (only the last " + MAX_JOBS + " are kept)." }); return true; } json(res, 200, v); return true; }
            const needEditor = () => { if (online(s)) return false; json(res, 409, { error: "No Z_Cut editor is connected with this key. Open the editor on the website (/zcut) and keep the tab open." }); return true; };
            if (req.method === "GET" && (p === "/api/zcut/state" || p === "/api/zcut/help")) { if (needEditor()) return true; const r = await enqueue(s, p.endsWith("state") ? "state" : "help", {}); if (p.endsWith("help") && r.ok && url.searchParams.get("format") !== "json") { res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8", ...cors() }); res.end(String(r.result)); return true; } json(res, r.ok ? 200 : 422, r); return true; }
            if (req.method === "POST" && p === "/api/zcut/run") {
                const b = await readJson(req); if (needEditor()) return true;
                let pr;
                if (typeof b.script === "string") pr = enqueue(s, "script", { code: b.script });
                else if (Array.isArray(b.commands)) pr = enqueue(s, "commands", { commands: b.commands });
                else if (typeof b.command === "string" || typeof b.cmd === "string") pr = enqueue(s, "run", { cmd: b.command || b.cmd, args: b.args || {} });
                else { json(res, 400, { error: "Send { command, args }, { commands: [{ command, args }, …] } or { script }" }); return true; }
                await sendJob(res, req, s, b, pr, false); return true;
            }
            if (req.method === "POST" && p === "/api/zcut/import") { const b = await readJson(req); if (!b.url) { json(res, 400, { error: "Send { url } (a direct link to a video, image or audio file). To send a file from your computer use POST /api/zcut/upload." }); return true; } if (needEditor()) return true; await sendJob(res, req, s, b, enqueue(s, "import", { url: String(b.url), name: b.name, at: b.at, add: b.add !== false })); return true; }
            if (req.method === "POST" && p === "/api/zcut/render") { const b = await readJson(req); if (needEditor()) return true; await sendJob(res, req, s, b, enqueue(s, "render", { comp: b.comp })); return true; }
            if (req.method === "POST" && (p === "/api/zcut/shortrender" || p === "/api/zcut/contactsheet" || p === "/api/zcut/report")) { const b = await readJson(req); if (needEditor()) return true; const kind = p.slice("/api/zcut/".length); await sendJob(res, req, s, b, enqueue(s, kind, { args: b })); return true; }
            if (req.method === "POST" && p === "/api/zcut/snapshot") { const b = await readJson(req); if (needEditor()) return true; await sendJob(res, req, s, b, enqueue(s, "snapshot", { time: b.time })); return true; }
            json(res, 404, { error: "Unknown Z_Cut API route. See " + baseUrl(req) + "/api/zcut/guide" }); return true;
        } catch (err) {
            if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : "Z_Cut bridge error: " + err.message });
            return true;
        }
    }
    return { handle, sessions, files, close: () => clearInterval(sweeper) };
}

function GUIDE(base) {
    return `# Z_Cut API (for AI assistants and scripts)

Z_Cut is a browser video editor on this site (${base}/zcut). This API drives an **open editor tab**.
The user opens the editor, taps **AI Link**, and gives you a link key. Send it on every request:

    Authorization: Bearer <link key>

## Endpoints
- \`GET  /api/zcut/ping\` — no key needed: is the service reachable? (\`{"ok":true,"service":"zcut"}\`). Try this first if a call fails.
- \`GET  /api/zcut/status\` — needs the link key: is the editor tab connected, and which jobs are running?
- \`GET  /api/zcut/jobs\` — the last jobs for this key (newest first): kind, label, status (running/done/failed/lost), error, result, file link. \`?status=running\`, \`?kind=render\`, \`?limit=20\`. \`GET /api/zcut/jobs/<id>\` for one. Use it to check whether an export or a past command really finished.
- Long jobs (render, shortrender, contactsheet, report, import, run): add \`"async": true\` to the body to get \`{"jobId":…}\` back at once, then poll \`/api/zcut/jobs/<jobId>\`.
- \`GET  /api/zcut/help\` — full command guide for this project (commands, properties, effects, presets, current layers). **Read this first.**
- \`GET  /api/zcut/state\` — the project as JSON (layers with ids, media, effects, keyframes).
- \`POST /api/zcut/run\` — run one command \`{"command":"split","args":{"layer":"<id>","time":2.5}}\`, several \`{"commands":[{"command":"…","args":{}}]}\`, or a JavaScript script \`{"script":"const s = zcut.state(); …"}\`.
- \`POST /api/zcut/import\` — \`{"url":"https://…/clip.mp4"}\` imports media from a link (the server must allow it).
- \`POST /api/zcut/upload?name=clip.mp4\` — raw file body; imports it and adds it to the timeline (\`&add=0\` to only import).
- \`POST /api/zcut/snapshot\` — \`{"time":1.5}\` → a PNG link of that frame, so you can look at the edit.
- \`POST /api/zcut/render\` — exports the work area to MP4 in the browser → a download link.
- \`POST /api/zcut/shortrender\` — \`{"range":"2-6","quality":"low"}\` renders only that range (max 30 s) at small size → an MP4 link. For AIs that can watch video. Takes a while; wait for the reply.
- \`POST /api/zcut/contactsheet\` — \`{"range":"0-10","count":8}\` → one PNG of labelled frames, so you can see the whole edit at a glance.
- \`POST /api/zcut/report\` — \`{"range":"0-20"}\` → cut times, markers and sound levels (peak, loudness, clipping) with plain notes.
- \`POST /api/zcut/mcp\` — an MCP server (Model Context Protocol) for apps that support connectors: send the link key as the Bearer token, or put it in the URL (\`/api/zcut/mcp/<key>\`) when the app only takes a URL. Tools: zcut_help, zcut_state, zcut_run, zcut_snapshot, zcut_contact_sheet, zcut_report, zcut_short_render, zcut_render, zcut_import.
- \`GET  /api/zcut/openapi.json\` — OpenAPI 3.1 spec (for ChatGPT custom GPT Actions).

## Rules
- Always use layer and media ids from \`/state\`; never guess them. Leave out \`layer\` to use the selected layer(s).
- Times: seconds (2.5), "hh:mm:ss:ff" timecode, or frames "45f".
- Errors come back as \`{"ok":false,"error":"…"}\` with a reason — read it and fix the call. A wrong name also returns \`did_you_mean\` (closest matches) and \`check_with:"help"\`; a failed command changes nothing.
- Graph and curves: \`getGraph\` reads keyframes and their curves, \`setKey\` edits one key (value, newTime, ease, curve), \`deleteKey\`, \`saveCurve\` / \`listCurves\` / \`deleteCurve\` keep named curves, and \`applyCurve\` takes a name or four numbers [x1,y1,x2,y2]. \`/help\` has the details and examples.
`;
}

function openapi(base) {
    const auth = [{ linkKey: [] }];
    const okResp = { "200": { description: "Result from the editor", content: { "application/json": { schema: { $ref: "#/components/schemas/Reply" } } } }, "409": { description: "No editor tab is connected with this key" }, "422": { description: "The editor reported an error (see error)" } };
    return {
        openapi: "3.1.0",
        info: { title: "Z_Cut editor API", version: "1.0.0", description: "Drive the Z_Cut browser video editor. The user opens " + base + "/zcut, taps AI Link and gives you the link key. Call getHelp first to learn the commands, effects and the current layers." },
        servers: [{ url: base }],
        components: {
            securitySchemes: { linkKey: { type: "http", scheme: "bearer", description: "The link key shown in the editor under AI Link" } },
            schemas: {
                Reply: { type: "object", properties: { ok: { type: "boolean" }, result: { description: "Command result (any JSON). For render/snapshot it holds a url." }, error: { type: "string" }, did_you_mean: { type: "array", items: { type: "string" }, description: "Closest matches when a name was wrong" }, check_with: { type: "string" }, log: { type: "array", items: { type: "string" } } } },
                Step: { type: "object", required: ["command"], properties: { command: { type: "string", description: "Command name, e.g. split, addKey, addEffect, applyPreset" }, args: { type: "object", additionalProperties: true } } }
            }
        },
        security: auth,
        paths: {
            "/api/zcut/jobs": { get: { operationId: "listJobs", summary: "Recent jobs for this key (newest first) with status, error, result and file links; use it to check whether an export or command finished", parameters: [{ name: "status", in: "query", schema: { type: "string", enum: ["queued", "running", "done", "failed", "lost"] } }, { name: "kind", in: "query", schema: { type: "string" } }, { name: "limit", in: "query", schema: { type: "integer" } }], responses: okResp } },
            "/api/zcut/status": { get: { operationId: "getStatus", summary: "Check that the editor tab is connected", responses: { "200": { description: "Status", content: { "application/json": { schema: { type: "object", properties: { connected: { type: "boolean" } } } } } } } } },
            "/api/zcut/help": { get: { operationId: "getHelp", summary: "Full guide: commands, properties, effects, presets and the current project. Read before editing.", parameters: [{ name: "format", in: "query", schema: { type: "string", enum: ["json"] }, description: "Use json to get the guide wrapped in a Reply" }], responses: { "200": { description: "Markdown guide", content: { "text/markdown": { schema: { type: "string" } }, "application/json": { schema: { $ref: "#/components/schemas/Reply" } } } } } } },
            "/api/zcut/state": { get: { operationId: "getState", summary: "Project state as JSON: layers (ids, timing, effects, keyframes), media, comps, fps", responses: okResp } },
            "/api/zcut/run": { post: { operationId: "runCommands", summary: "Run one command, a list of commands, or a JavaScript script in the editor", requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { command: { type: "string" }, args: { type: "object", additionalProperties: true }, commands: { type: "array", items: { $ref: "#/components/schemas/Step" } }, script: { type: "string", description: "JavaScript with zcut.run(), zcut.state(), log() and sleep()" } } } } } }, responses: okResp } },
            "/api/zcut/import": { post: { operationId: "importMedia", summary: "Import a video, image or audio file from a direct URL and add it to the timeline", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string" }, name: { type: "string" }, at: { description: "Timeline time to place it" }, add: { type: "boolean", default: true } } } } } }, responses: okResp } },
            "/api/zcut/snapshot": { post: { operationId: "snapshotFrame", summary: "Render one frame to a PNG and return its URL so you can see the edit", requestBody: { content: { "application/json": { schema: { type: "object", properties: { time: { description: "Seconds or timecode; default the playhead" } } } } } }, responses: okResp } },
            "/api/zcut/shortrender": { post: { operationId: "shortRender", summary: "Render only a short range (max 30 s) at small size to an MP4 and return its URL. Use only if you can watch video.", requestBody: { content: { "application/json": { schema: { type: "object", properties: { range: { type: "string", description: "e.g. 2.5-5 or 00:02-00:05" }, start: {}, end: {}, quality: { type: "string", enum: ["draft", "low", "medium", "full"] } } } } } }, responses: okResp } },
            "/api/zcut/contactsheet": { post: { operationId: "contactSheet", summary: "One PNG of evenly spaced, timecode-labelled frames of the edit", requestBody: { content: { "application/json": { schema: { type: "object", properties: { range: { type: "string" }, count: { type: "integer", minimum: 2, maximum: 16 }, columns: { type: "integer" }, tileWidth: { type: "integer" } } } } } }, responses: okResp } },
            "/api/zcut/report": { post: { operationId: "editReport", summary: "Cut times, markers and sound levels (peak, loudness, clipping) for a range (max 120 s)", requestBody: { content: { "application/json": { schema: { type: "object", properties: { range: { type: "string" }, start: {}, end: {} } } } } }, responses: okResp } },
            "/api/zcut/render": { post: { operationId: "renderVideo", summary: "Export the work area to MP4 in the browser and return a download URL (can take minutes)", requestBody: { content: { "application/json": { schema: { type: "object", properties: { comp: { type: "string" } } } } } }, responses: okResp } }
        }
    };
}

module.exports = { createZcutBridge };

// Run on its own for testing:  node dev/zcutBridge.js   → http://127.0.0.1:4180/zcut
if (require.main === module) {
    const bridge = createZcutBridge();
    const port = +(process.env.ZCUT_PORT || 4180), host = process.env.ZCUT_HOST || "127.0.0.1";
    http.createServer(async (req, res) => { const url = new URL(req.url, "http://localhost"); if (url.pathname === "/") { res.writeHead(302, { Location: "/zcut" }); res.end(); return; } if (!(await bridge.handle(req, res, url))) { res.writeHead(404); res.end("Not found"); } })
        .listen(port, host, () => console.log("[Z_Cut] Editor on http://" + host + ":" + port + "/zcut · API guide /api/zcut/guide"));
}
