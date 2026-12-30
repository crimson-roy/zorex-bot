"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zorex-invest-"));

const dir = process.env.DATA_DIR;
const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
const read = name => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));

const { investCommand } = require("../commands/invest");

const USER = "111@lid";
const GROUP = "g@g.us";
const realRandom = Math.random;

function setup(wallet = 1000000) {
    write("users.json", { [USER]: { wallet, bank: 0 } });
    write("inventory.json", {});
    write("market.json", {});
    try { fs.unlinkSync(path.join(dir, "invest-views.json")); } catch (_) {}
}

function chat() {
    const sent = [];
    return {
        sent,
        sock: { sendMessage: async (jid, content) => sent.push(content.text) }
    };
}

const message = () => ({ key: { remoteJid: GROUP, participant: USER, id: "M" } });

async function run(text) {
    const { sock, sent } = chat();
    await investCommand(sock, message(), text);
    return sent.join("\n");
}

async function main() {
    // The rate used for buying (market is created on first use).
    setup();
    Math.random = () => 0.99;
    await run(".invest");
    const rate = read("market.json").gold.rate;
    const listing = await run(".invest");
    assert(listing.includes("at least 10 minutes before any purchase has a 15% risk"), listing);
    console.log("PASS the .invest window ends with the scam note");
    fs.unlinkSync(path.join(dir, "invest-views.json"));

    // 1. Buying blind and unlucky: money gone, nothing received.
    Math.random = () => 0.1;
    let out = await run(".invest buy gold 2");
    assert(out.includes("SCAMMED"), out);
    assert.equal(read("users.json")[USER].wallet, 1000000 - rate * 2);
    assert.deepEqual(read("inventory.json"), {});
    console.log("PASS blind buy, unlucky roll: scammed, money lost, nothing received");

    // 2. Buying blind and lucky: a normal purchase.
    setup();
    Math.random = () => 0.99;
    await run(".invest");
    fs.unlinkSync(path.join(dir, "invest-views.json"));
    out = await run(".invest buy gold 2");
    assert(out.includes("BOUGHT"), out);
    assert.equal(read("inventory.json")[USER][0].quantity, 2);
    console.log("PASS blind buy, lucky roll: normal purchase");

    // 3. Checked .invest just now: never scammed, even on the worst roll.
    setup();
    Math.random = () => 0.99;
    await run(".invest");
    Math.random = () => 0;
    out = await run(".invest buy gold 1");
    assert(out.includes("BOUGHT"), out);
    console.log("PASS bought after checking .invest: safe");

    // 4. The check expires after 10 minutes.
    write("invest-views.json", { [USER]: Date.now() - 11 * 60 * 1000 });
    Math.random = () => 0.1;
    out = await run(".invest buy gold 1");
    assert(out.includes("SCAMMED"), out);
    write("invest-views.json", { [USER]: Date.now() - 9 * 60 * 1000 });
    out = await run(".invest buy gold 1");
    assert(out.includes("BOUGHT"), out);
    console.log("PASS check lasts 10 minutes (9 min safe, 11 min risky)");

    // 5. A price stuck at 1 can climb again.
    setup();
    write("market.json", { art: { rate: 1, lastTick: Date.now() - 12 * 30 * 60 * 1000 } });
    Math.random = () => 0.99;                 // no crash, biggest gain every tick
    await run(".invest");
    const art = read("market.json").art;
    assert(art.rate > 1, "art stayed at " + art.rate);
    console.log("PASS price at 1 climbs back (" + art.rate + " after 12 good ticks)");

    // 6. An old market file without the unrounded price still loads.
    assert(Number.isFinite(art.exact));
    console.log("PASS unrounded price is stored");
}

main()
    .catch(err => { console.error("FAIL", err); process.exitCode = 1; })
    .finally(() => { Math.random = realRandom; });
