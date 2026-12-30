// Extracts bridgeFetchRetry from the editor and checks it survives a server restart.
const fs = require("fs"), assert = require("assert"), path = require("path");
const html = fs.readFileSync(path.join(__dirname, "..", "work", "zcut.html"), "utf8");
const m = /async function bridgeFetchRetry[\s\S]*?\n}\n/.exec(html); assert.ok(m, "bridgeFetchRetry not found");
(async () => {
  const run = async (script, maxMs) => { let calls = 0; const bridgeFetch = async () => { calls++; return script(calls); }; const setBridgeStatus = () => {};
    const sleepless = (fn) => fn;
    const f = new Function("bridgeFetch", "setBridgeStatus", m[0] + "; return bridgeFetchRetry;")(bridgeFetch, setBridgeStatus);
    return { f, calls: () => calls }; };
  // network error twice (server down), 502 once (proxy), then success
  let r = await run(n => { if (n <= 2) throw new TypeError("Failed to fetch"); if (n === 3) return { status: 502 }; return { status: 200, ok: true }; });
  const res = await r.f("/x", {}, 60000); assert.equal(res.status, 200); assert.equal(r.calls(), 4);
  // 4xx is returned at once, not retried
  r = await run(() => ({ status: 401 })); assert.equal((await r.f("/x")).status, 401); assert.equal(r.calls(), 1);
  // gives up when the window passes
  r = await run(() => { throw new TypeError("Failed to fetch"); });
  await assert.rejects(r.f("/x", {}, 1500), /Failed to fetch/);
  console.log("Z_Cut bridge retry tests passed.");
})().catch(e => { console.error(e); process.exitCode = 1; });
