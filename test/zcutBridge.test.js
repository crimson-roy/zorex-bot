"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createZcutBridge } = require("../dev/zcutBridge");

async function main() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcut-bridge-test-"));
    const htmlPath = path.join(tempDir, "zcut.html");
    fs.writeFileSync(htmlPath, "<!doctype html><title>Z_Cut smoke test</title>");

    const bridge = createZcutBridge({
        htmlPath,
        filesDir: path.join(tempDir, "files"),
        publicBase: "http://127.0.0.1"
    });

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, "http://127.0.0.1");
        if (!(await bridge.handle(req, res, url))) {
            res.writeHead(404);
            res.end("Not found");
        }
    });

    try {
        await new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
        });

        const address = server.address();
        const base = `http://127.0.0.1:${address.port}`;

        const page = await fetch(base + "/zcut");
        assert.equal(page.status, 200);
        assert.match(await page.text(), /Z_Cut smoke test/);

        const ping = await fetch(base + "/api/zcut/ping");
        assert.equal(ping.status, 200);
        assert.deepEqual(await ping.json(), { ok: true, service: "zcut", version: 1 });

        const guide = await fetch(base + "/api/zcut/guide");
        assert.equal(guide.status, 200);
        assert.match(await guide.text(), /Z_Cut API/);

        const linkResponse = await fetch(base + "/api/zcut/link", { method: "POST" });
        assert.equal(linkResponse.status, 200);
        const { key } = await linkResponse.json();
        assert.match(key, /^[a-f0-9]{32}$/);

        const status = await fetch(base + "/api/zcut/status", {
            headers: { Authorization: "Bearer " + key }
        });
        assert.equal(status.status, 200);
        assert.equal((await status.json()).connected, false);

        // editor round trip: a wrong-name error must reach the AI with did_you_mean
        const auth = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
        const nextPromise = fetch(base + "/api/zcut/editor/next?wait=5", { headers: auth }).then(r => r.json());
        await new Promise(resolve => setTimeout(resolve, 150));
        const runPromise = fetch(base + "/api/zcut/run", { method: "POST", headers: auth, body: JSON.stringify({ command: "setEfect", args: {} }) });
        const next = await nextPromise;
        assert.ok(next.job, "the editor should receive the job");
        await fetch(base + "/api/zcut/editor/done", { method: "POST", headers: auth, body: JSON.stringify({ id: next.job.id, ok: false, error: "no such command 'setEfect'. Did you mean: setEffect?", did_you_mean: ["setEffect"] }) });
        const run = await runPromise;
        assert.equal(run.status, 422);
        const runBody = await run.json();
        assert.deepEqual(runBody.did_you_mean, ["setEffect"]);
        assert.equal(runBody.check_with, "help");
        assert.match(await (await fetch(base + "/api/zcut/guide")).text(), /ping[\s\S]*getGraph/);

        // preview endpoints reach the editor as their own job kinds with args
        for (const [route, kind] of [["shortrender", "shortrender"], ["contactsheet", "contactsheet"], ["report", "report"]]) {
            const np = fetch(base + "/api/zcut/editor/next?wait=5", { headers: auth }).then(r => r.json());
            await new Promise(resolve => setTimeout(resolve, 100));
            const rp = fetch(base + "/api/zcut/" + route, { method: "POST", headers: auth, body: JSON.stringify({ range: "1-2" }) });
            const nx = await np; assert.equal(nx.job.kind, kind); assert.deepEqual(nx.job.args, { range: "1-2" });
            await fetch(base + "/api/zcut/editor/done", { method: "POST", headers: auth, body: JSON.stringify({ id: nx.job.id, ok: true, result: { start: 1, end: 2 } }) });
            const rr = await rp; assert.equal(rr.status, 200); assert.equal((await rr.json()).result.start, 1);
        }
        const spec = await (await fetch(base + "/api/zcut/openapi.json")).json();
        for (const route of ["shortrender", "contactsheet", "report"]) assert.ok(spec.paths["/api/zcut/" + route], route + " missing from openapi");

        // ---- MCP endpoint: behave like an MCP client ----
        const rpc = async (method, params, id, headers = auth, path = "/api/zcut/mcp") => { const r = await fetch(base + path, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }); return { status: r.status, body: r.status === 202 || r.status === 204 ? null : await r.json() }; };
        const noKey = await fetch(base + "/api/zcut/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); assert.equal(noKey.status, 401);
        assert.equal((await fetch(base + "/api/zcut/mcp", { headers: auth })).status, 405);
        const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, 1);
        assert.equal(init.status, 200); assert.equal(init.body.result.protocolVersion, "2025-06-18"); assert.equal(init.body.result.serverInfo.name, "zcut"); assert.ok(init.body.result.capabilities.tools);
        const oldVer = await rpc("initialize", { protocolVersion: "1999-01-01" }, 2); assert.equal(oldVer.body.result.protocolVersion, "2025-06-18");
        const note = await fetch(base + "/api/zcut/mcp", { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }); assert.equal(note.status, 202);
        const list = await rpc("tools/list", {}, 3); const names = list.body.result.tools.map(t => t.name);
        for (const n of ["zcut_help", "zcut_state", "zcut_run", "zcut_snapshot", "zcut_contact_sheet", "zcut_report", "zcut_short_render", "zcut_render", "zcut_import"]) assert.ok(names.includes(n), n + " missing");
        for (const t of list.body.result.tools) { assert.equal(t.inputSchema.type, "object"); assert.ok(t.description.length > 20); assert.equal(typeof t.annotations.readOnlyHint === "boolean" || t.annotations.readOnlyHint === undefined, true); }
        assert.equal(list.body.result.tools.find(t => t.name === "zcut_state").annotations.readOnlyHint, true);
        assert.equal((await rpc("nope", {}, 4)).body.error.code, -32601);
        assert.equal((await rpc("ping", {}, 5)).body.result && true, true);
        // editor plays its part: a run call arrives as a job and the reply comes back as MCP content
        const np2 = fetch(base + "/api/zcut/editor/next?wait=5", { headers: auth }).then(r => r.json());
        await new Promise(resolve => setTimeout(resolve, 100));
        const callP = rpc("tools/call", { name: "zcut_run", arguments: { command: "setEfect", args: {} } }, 6);
        const job2 = await np2; assert.equal(job2.job.kind, "run"); assert.equal(job2.job.cmd, "setEfect");
        await fetch(base + "/api/zcut/editor/done", { method: "POST", headers: auth, body: JSON.stringify({ id: job2.job.id, ok: false, error: "no such command 'setEfect'. Did you mean: setEffect?", did_you_mean: ["setEffect"] }) });
        const call = await callP; assert.equal(call.body.result.isError, true); assert.match(call.body.result.content[0].text, /setEffect/); assert.match(call.body.result.content[0].text, /did_you_mean/);
        // snapshot: the picture is returned inline as an image block, and as a link
        const np3 = fetch(base + "/api/zcut/editor/next?wait=5", { headers: auth }).then(r => r.json());
        await new Promise(resolve => setTimeout(resolve, 100));
        const snapP = rpc("tools/call", { name: "zcut_snapshot", arguments: { time: 1 } }, 7);
        const job3 = await np3; assert.equal(job3.job.kind, "snapshot");
        const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
        const up = await fetch(base + "/api/zcut/editor/file?name=frame.png", { method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "image/png" }, body: png }); const { file: fid } = await up.json();
        await fetch(base + "/api/zcut/editor/done", { method: "POST", headers: auth, body: JSON.stringify({ id: job3.job.id, ok: true, result: { __file: fid, time: 1 } }) });
        const snap = await snapP; assert.equal(snap.body.result.isError, false);
        const img = snap.body.result.content.find(c => c.type === "image"); assert.ok(img, "image block missing"); assert.equal(img.mimeType, "image/png"); assert.equal(Buffer.from(img.data, "base64").length, png.length);
        assert.match(snap.body.result.content[0].text, /\/api\/zcut\/files\//);
        // the key can also live in the URL
        const viaUrl = await rpc("tools/list", {}, 8, { "Content-Type": "application/json" }, "/api/zcut/mcp/" + key); assert.equal(viaUrl.status, 200); assert.ok(viaUrl.body.result.tools.length >= 9);
        const badKey = await rpc("tools/list", {}, 9, { "Content-Type": "application/json" }, "/api/zcut/mcp/" + "0".repeat(32)); assert.equal(badKey.status, 401);
        // a batch of requests
        const batch = await fetch(base + "/api/zcut/mcp", { method: "POST", headers: auth, body: JSON.stringify([{ jsonrpc: "2.0", id: 10, method: "ping" }, { jsonrpc: "2.0", id: 11, method: "tools/list" }]) }); assert.equal((await batch.json()).length, 2);
        // unknown tool
        const unk = await rpc("tools/call", { name: "zcut_nope", arguments: {} }, 12); assert.equal(unk.body.result.isError, true);

        const unauthorized = await fetch(base + "/api/zcut/state");
        assert.equal(unauthorized.status, 401);

        console.log("Z_Cut bridge smoke tests passed.");
    } finally {
        bridge.close();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
