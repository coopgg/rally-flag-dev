// Locker behaviour checks (dev-only). site-check.js covers how the Locker
// looks (axe, layout, contrast); this covers what it does: moves, tags,
// loadouts, max Power, in-game loadouts, DIM import and apply, loadout and
// tag sync between two devices, Bungie maintenance, and the two
// Cloudflare Workers' rules. Bungie's write endpoints, the sync service and
// the DIM helper are mocked (the workers' own code runs in-process against
// an in-memory database); Bungie's public item database loads live, as in
// site-check.js. Exits 1 if anything fails.
//
//   cd tests && npm run locker
import { createRequire } from "module";
import { fileURLToPath } from "url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const fs = require("fs"), path = require("path");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://coopgg.github.io/rally-flag-dev/";
const SYNC = "https://rallyflag-sync.rallyflag.workers.dev/";
const RELAY = "https://rallyflag-dim.rallyflag.workers.dev/";
const MEMBER = "4611686018400000000";
const TYPES = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
const DEMO = JSON.parse(fs.readFileSync(path.join(ROOT, "assets/locker-demo.json"), "utf8"));
const WEEK = JSON.parse(fs.readFileSync(path.join(ROOT, "assets/your-week-demo.json"), "utf8"));
const [TITAN] = DEMO.profile.data.characterIds;
const INV_CAP = 9; // unequipped items per slot on a character
const MAINT = { ErrorCode: 5, ThrottleSeconds: 0, ErrorStatus: "SystemDisabled", Message: "This system is temporarily disabled for maintenance.", MessageData: {} };

// ---------- results ----------
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? "✅ " : "❌ ") + name + (ok || detail == null ? "" : " — " + detail)); }
// ONLY=<part of a section name> runs just the matching sections; DEBUG=1 shows more of an error.
async function section(name, fn){
  if (process.env.ONLY && !name.toLowerCase().includes(process.env.ONLY.toLowerCase())) return;
  try { await fn(); } catch (e){ check(name + " ran to the end", false, e.message.split("\n").slice(0, process.env.DEBUG ? 30 : 1).join(" | ")); }
}

// ---------- the workers, in-process ----------
// The workers are ES modules with `export default`; load them from source.
const loadWorker = async file => (await import("data:text/javascript," + encodeURIComponent(fs.readFileSync(path.join(ROOT, file), "utf8")))).default;
function fakeD1(){
  const rows = new Map(), shares = new Map();
  return { rows, shares, prepare(sql){ return { bind(...a){ return /\bshares\b/.test(sql) ? shareSql(shares, sql, a) : {
    async first(){ const r = rows.get(a[0]); return r ? { data: r.data, version: r.version } : null; },
    async run(){
      if (/^INSERT/.test(sql)){ if (rows.has(a[0])) return { meta: { changes: 0 } }; rows.set(a[0], { data: a[1], version: 1 }); return { meta: { changes: 1 } }; }
      if (/^UPDATE/.test(sql)){ const [data, next, , id, base] = a; const r = rows.get(id); if (!r || r.version !== base) return { meta: { changes: 0 } }; rows.set(id, { data, version: next }); return { meta: { changes: 1 } }; }
      if (/^DELETE/.test(sql)) return { meta: { changes: rows.delete(a[0]) ? 1 : 0 } };
      throw new Error("unexpected SQL: " + sql);
    } }; } }; } };
}
// The share-link table: id -> { owner, data, created_at }.
function shareSql(shares, sql, a){
  const mine = owner => [...shares.values()].filter(r => r.owner === owner);
  return {
    async first(){
      if (/^SELECT data, created_at FROM shares WHERE id = \?$/.test(sql)){ const r = shares.get(a[0]); return r ? { data: r.data, created_at: r.created_at } : null; }
      if (/^SELECT COUNT\(\*\) AS n FROM shares WHERE owner = \?$/.test(sql)) return { n: mine(a[0]).length };
      if (/^SELECT id FROM shares WHERE owner = \? AND data = \?$/.test(sql)){ const r = mine(a[0]).find(x => x.data === a[1]); return r ? { id: r.id } : null; }
      throw new Error("unexpected SQL: " + sql);
    },
    async run(){
      if (/^INSERT INTO shares/.test(sql)){ if (shares.has(a[0])) return { meta: { changes: 0 } }; shares.set(a[0], { id: a[0], owner: a[1], data: a[2], created_at: a[3] }); return { meta: { changes: 1 } }; }
      if (/^DELETE FROM shares WHERE owner = \?$/.test(sql)){ const gone = mine(a[0]); gone.forEach(r => shares.delete(r.id)); return { meta: { changes: gone.length } }; }
      throw new Error("unexpected SQL: " + sql);
    }
  };
}
// The workers call fetch (Bungie for sign-in checks, dim.gg for shares) and
// caches.default; answer those here instead of the network.
const TOKENS = { GOOD: [MEMBER] };
const DIM_PAGE = fs.readFileSync(path.join(ROOT, "tests/fixtures/dim-share.html"), "utf8");
const dimPages = { hneqrla: DIM_PAGE };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.includes("GetMembershipsForCurrentUser")){
    const tok = String((opts.headers || {}).Authorization || "").replace("Bearer ", "");
    if (!TOKENS[tok]) return new Response(JSON.stringify({ ErrorCode: 99 }), { status: 401 });
    return new Response(JSON.stringify({ ErrorCode: 1, Response: { destinyMemberships: TOKENS[tok].map(id => ({ membershipId: id, membershipType: 3 })) } }));
  }
  const dim = url.match(/^https:\/\/dim\.gg\/([a-z0-9]+)\//);
  if (dim) return dimPages[dim[1]] ? new Response(dimPages[dim[1]], { status: 200 }) : new Response("not found", { status: 404 });
  return realFetch(url, opts);
};
const cacheStore = new Map();
globalThis.caches = { default: { async match(req){ const v = cacheStore.get(req.url); return v ? new Response(v) : undefined; }, async put(req, res){ cacheStore.set(req.url, await res.text()); } } };
const SyncWorker = await loadWorker("tools/sync-worker/worker.js");
const RelayWorker = await loadWorker("tools/dim-relay/worker.js");

// ---------- browser helpers ----------
const browser = await chromium.launch(process.env.PW_CHROMIUM ? { executablePath: process.env.PW_CHROMIUM } : {}) /* PW_CHROMIUM: a preinstalled browser when Playwright's own build isn't there */;
// opts: { real } signs in with a fake session and mocks Bungie's profile and
// actions; { env } is the sync service's database (shared = two devices).
const CLARITY_FIX = { version: 1, perks: {} };
async function open(opts = {}){
  const context = await browser.newContext({ viewport: { width: opts.width || 1280, height: 900 }, serviceWorkers: "block", isMobile: (opts.width || 1280) < 900, hasTouch: !!opts.touch });
  if (opts.real) await context.addInitScript(() => sessionStorage.setItem("rallyflag_bungie_auth", JSON.stringify({ access_token: "GOOD", access_expires_at: Date.now() + 3600e3 })));
  await context.route(new RegExp("^(" + BASE.replace(/[.\/]/g, "\\$&") + "|https://rallyflag\\.gg/)"), r => {
    const rel = new URL(r.request().url()).pathname.replace(/^\/(rally-flag-dev\/)?/, "") || "index.html";
    const file = path.join(ROOT, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) r.fulfill({ body: fs.readFileSync(file), contentType: TYPES[path.extname(file)] || "application/octet-stream" });
    else r.continue();
  });
  const calls = [];
  if (opts.real){
    await context.route("https://www.bungie.net/Platform/User/GetMembershipsForCurrentUser/", r => r.fulfill(opts.down ? maint() : json({ ErrorCode: 1, Response: { primaryMembershipId: MEMBER, destinyMemberships: [{ membershipType: 3, membershipId: MEMBER, displayName: "Main" }].concat(opts.accounts || []) } })));
    await context.route(new RegExp("/Profile/(" + MEMBER + "|" + (opts.accounts || []).map(a => a.membershipId).concat(["x"]).join("|") + ")/\\?components"), r => {
      calls.push({ ep: "Profile", body: r.request().url() });
      if (opts.down) return r.fulfill(maint());
      // Your Week's call (milestones, pursuits, seals).
      if (/components=[^&]*202/.test(r.request().url())){ calls.push({ ep: "Week profile", body: r.request().url() }); return r.fulfill(json({ ErrorCode: 1, Response: WEEK.progress })); }
      const p = JSON.parse(JSON.stringify(DEMO)); p.responseMintedTimestamp = new Date(Date.now() - 600000).toISOString();
      if (opts.profile) opts.profile(p);
      r.fulfill(json({ ErrorCode: 1, Response: p }));
    });
    // Raid/dungeon activity history for Your Week (times relative to now, as in the sample).
    await context.route(/\/Stats\/Activities\//, r => {
      const u = r.request().url(), c = (u.match(/Character\/(\d+)/) || [])[1], mode = +(u.match(/mode=(\d+)/) || [])[1];
      calls.push({ ep: "Activity history", body: u });
      const list = (WEEK.activityHistory[c] || []).filter(a => a.activityDetails.mode === mode).map(a => Object.assign({}, a, { period: new Date(Date.now() - a._hoursAgo * 3600e3).toISOString() }));
      r.fulfill(json({ ErrorCode: 1, Response: { activities: list } }));
    });
    await context.route(/\/Platform\/Destiny2\/Actions\//, r => {
      const ep = r.request().url().split("/Actions/")[1].replace(/^Items\//, "").replace(/\/$/, "");
      const body = JSON.parse(r.request().postData() || "{}");
      calls.push({ ep, body });
      if (opts.refuseOnce && opts.refuseOnce(ep, body)){ opts.refuseOnce = null; return r.fulfill(json({ ErrorCode: 1679, ErrorStatus: "DestinySocketActionNotAllowed", Message: "Not enough energy" })); }
      r.fulfill(json({ ErrorCode: 1, Response: 0 }));
    });
    if (opts.down) await context.route("https://www.bungie.net/Platform/Destiny2/Manifest/", r => r.fulfill(maint()));
  }
  // Clarity's perk descriptions: a small stand-in (CLARITY_FIX), counted.
  const clarityCalls = [];
  await context.route(/Live-Clarity-Database\/live\//, r => {
    const file = r.request().url().split("/live/")[1];
    clarityCalls.push(file);
    r.fulfill({ status: 200, contentType: "text/plain", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(file === "versions.json" ? { descriptions: CLARITY_FIX.version } : CLARITY_FIX.perks) });
  });
  // Bungie's public milestones (Master raid surges on Home and This Week).
  if (opts.milestones) await context.route(/\/Platform\/Destiny2\/Milestones\/$/, r => opts.milestones === "down" ? r.fulfill(maint()) : r.fulfill(json({ ErrorCode: 1, Response: opts.milestones })));
  const syncEnv = opts.env || { DB: fakeD1() }; // shared between pages = one account on two devices
  await context.route(SYNC + "**", r => viaWorker(SyncWorker, r, syncEnv));
  await context.route(RELAY + "**", r => opts.relay ? r.fulfill(json(opts.relay)) : viaWorker(RelayWorker, r, {}));
  if (opts.clock) await context.clock.install();
  const page = await context.newPage();
  page.errors = []; page.on("pageerror", e => page.errors.push(process.env.DEBUG ? e.stack : e.message));
  // Something the Content-Security-Policy blocked is a broken feature too.
  // (Not axe's own fetch() of the Google Fonts stylesheet: visitors never make it.)
  page.on("console", m => { const t = m.text(); if (m.type() === "error" && /Content Security Policy/.test(t) && !/^Connecting to 'https:\/\/fonts\.googleapis\.com\//.test(t)) page.errors.push(t.slice(0, 200)); });
  page.calls = calls; page.context_ = context; page.clarityCalls = clarityCalls;
  await page.goto(opts.url || BASE + "locker.html" + (opts.real ? "" : "?demo") + (opts.hash || ""));
  if (!opts.down && !opts.signedOut) await page.waitForSelector(opts.ready || "#locker-app:not([hidden])", { timeout: 120000 });
  await page.waitForTimeout(opts.real ? 2200 : 600);
  return page;
}
const json = body => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const maint = () => ({ status: 503, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(MAINT) });
async function viaWorker(worker, route, env){
  const q = route.request();
  const res = await worker.fetch(new Request(q.url(), { method: q.method(), headers: q.headers(), body: ["PUT", "POST"].includes(q.method()) ? q.postData() : undefined }), env);
  route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: res.status === 204 ? "" : await res.text() });
}
const idle = p => p.waitForFunction(() => !document.body.classList.contains("locker-busy"), null, { timeout: 90000 }).then(() => p.waitForTimeout(300));
const toastText = p => p.textContent("#locker-toast");
// Imports always open the review (every slot, yours to swap): save it as it stands.
const importAndSave = async (p, link) => { await p.fill("#lo-dim", link); await p.click("#lo-dim-go"); await p.waitForSelector("#lo-h-review"); await p.click("#lo-review-save"); await p.waitForTimeout(400); };
const status = p => p.evaluate(() => [...document.querySelectorAll("#view-loadouts .lo-detail:not([hidden]) .lo-status")].map(x => x.textContent).join(" || "));
const comeBack = p => p.evaluate(() => { const now = Date.now; Date.now = () => now() + 120000; document.dispatchEvent(new Event("visibilitychange")); }).then(() => p.waitForTimeout(2200));
const allItems = [].concat(DEMO.profileInventory.data.items, ...Object.values(DEMO.characterInventories.data).map(c => c.items), ...Object.values(DEMO.characterEquipment.data).map(c => c.items));
const hashOf = id => (allItems.find(i => i.itemInstanceId === id) || {}).itemHash;
const bucketOfDemo = id => (allItems.find(i => i.itemInstanceId === id) || {}).bucketHash;
const SUBCLASS_BUCKET = 3284755031;
// axe on what's showing now (site-check.js covers the Locker's other states).
const AXE = fs.readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
async function axe(p){
  await p.evaluate(AXE);
  return p.evaluate(async () => (await axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa", "best-practice"] })).violations.map(v => v.id + "×" + v.nodes.length));
}
const SHOTS = process.env.SHOTS; // a folder: save screenshots of the share states there
const shot = (p, name) => SHOTS ? p.screenshot({ path: path.join(SHOTS, name + ".png"), fullPage: true }) : null;

// ---------- 1. Workers ----------
await section("Sync worker", async () => {
  const env = { DB: fakeD1() };
  const call = async (method, { token = "GOOD", origin = "https://coopgg.github.io", id = MEMBER, body } = {}) => {
    const res = await SyncWorker.fetch(new Request(SYNC + "loadouts/" + id, { method, headers: Object.assign({ Origin: origin }, token ? { Authorization: "Bearer " + token } : {}), body: body ? JSON.stringify(body) : undefined }), env);
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: res.status === 204 ? null : await res.json() };
  };
  let r = await call("GET"); check("sync: empty account reads as version 0", r.status === 200 && r.body.version === 0 && r.cors === "https://coopgg.github.io", JSON.stringify(r));
  r = await call("PUT", { body: { base: 0, loadouts: [{ id: "a", at: 1 }], deleted: {}, tags: { x: { t: "junk", at: 2 } } } }); check("sync: first save is version 1", r.status === 200 && r.body.version === 1, JSON.stringify(r));
  r = await call("PUT", { body: { base: 0, loadouts: [], deleted: {} } }); check("sync: a stale save gets 409 with the newer copy", r.status === 409 && r.body.loadouts.length === 1 && r.body.tags.x.t === "junk", JSON.stringify(r));
  r = await call("GET", { id: "4611686018499999999" }); check("sync: someone else's account is refused", r.status === 403);
  r = await call("GET", { token: null }); check("sync: no sign-in is refused", r.status === 401);
  r = await call("GET", { token: "BAD" }); check("sync: a sign-in Bungie rejects is refused", r.status === 401);
  r = await call("GET", { origin: "https://example.com" }); check("sync: other websites are refused, without CORS", r.status === 403 && !r.cors);
  r = await call("PUT", { body: { base: 1, loadouts: [], deleted: {}, tags: [] } }); check("sync: malformed tags are refused", r.status === 400);
  r = await call("PUT", { body: { base: 1, loadouts: [{ id: "z", pad: "x".repeat(300000) }], deleted: {} } }); check("sync: oversized saves are refused", r.status === 413);
  r = await call("DELETE"); const after = await call("GET"); check("sync: DELETE removes the account's row", r.status === 200 && after.body.version === 0 && !env.DB.rows.size);
});
await section("Share worker", async () => {
  const env = { DB: fakeD1() };
  const call = async (method, path, { token = "GOOD", origin = "https://coopgg.github.io", body } = {}) => {
    const res = await SyncWorker.fetch(new Request(SYNC + path, { method, headers: Object.assign({ Origin: origin }, token ? { Authorization: "Bearer " + token } : {}), body: body ? JSON.stringify(body) : undefined }), env);
    return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: await res.json() };
  };
  const lo = { name: "Shared", cls: 0, items: [{ id: "6917529000000000001", hash: 1234567 }, { id: "x", hash: 7654321 }], subclass: { hash: 99, sockets: { 0: 5, 1: "bad" } }, mods: [11, "x"], cosmetics: {}, dim: { id: "abc" }, note: "secret" };
  let r = await call("POST", "shares/" + MEMBER, { token: null, body: { loadout: lo } }); check("share: making a link needs a sign-in", r.status === 401);
  r = await call("POST", "shares/4611686018499999999", { body: { loadout: lo } }); check("share: not for someone else's account", r.status === 403);
  r = await call("POST", "shares/" + MEMBER, { body: { loadout: { name: "x", items: [] } } }); check("share: a loadout with no gear is refused", r.status === 400);
  r = await call("POST", "shares/" + MEMBER, { body: { loadout: lo } });
  const id = r.body.id;
  check("share: a link gets a short id", r.status === 200 && /^[a-z0-9]{8}$/.test(id) && !/[01lio]/.test(id), JSON.stringify(r.body));
  r = await call("POST", "shares/" + MEMBER, { body: { loadout: lo } }); check("share: sharing the same loadout again keeps its link", r.body.id === id && env.DB.shares.size === 1);
  const row = env.DB.shares.get(id);
  check("share: stores the loadout only (no instance ids, notes or DIM id; owner hashed)", !/6917529000000000001|secret|abc|bad/.test(row.data) && row.owner !== MEMBER && /^[0-9a-f]{64}$/.test(row.owner) && JSON.parse(row.data).mods.join() === "11", row.data);
  r = await call("GET", "share/" + id, { token: null }); check("share: opening a link needs no sign-in", r.status === 200 && r.body.loadout.name === "Shared" && r.body.loadout.items.length === 2 && r.cors === "https://coopgg.github.io");
  r = await call("GET", "share/" + id, { token: null, origin: "https://example.com" }); check("share: other websites can't read links", r.status === 403 && !r.cors);
  r = await call("GET", "shares/" + MEMBER); check("share: counts your links", r.body.count === 1);
  r = await call("DELETE", "shares/" + MEMBER); const gone = await call("GET", "share/" + id, { token: null });
  check("share: Delete my share links removes them all", r.body.deleted === 1 && gone.status === 404 && /deleted/.test(gone.body.error), JSON.stringify(gone));
});
await section("DIM relay worker", async () => {
  const call = async (q, origin = "https://rallyflag.gg") => { const res = await RelayWorker.fetch(new Request(RELAY + q, { headers: { Origin: origin } }), {}); return { status: res.status, cors: res.headers.get("access-control-allow-origin"), body: await res.json() }; };
  let r = await call("?url=" + encodeURIComponent("https://dim.gg/hneqrla/ItzChantall-Solar"));
  check("relay: reads the loadout out of a dim.gg page", r.status === 200 && r.body.name === "ItzChantall - Solar" && r.body.equipped.length === 9 && r.cors === "https://rallyflag.gg", JSON.stringify(r).slice(0, 200));
  r = await call("?id=zzzzzzz"); check("relay: unknown share id is 404", r.status === 404);
  r = await call("?url=" + encodeURIComponent("https://example.com/x")); check("relay: non-DIM links are refused", r.status === 400);
  r = await call("?id=hneqrla", "https://example.com"); check("relay: no CORS for other websites", r.status === 200 && !r.cors);
});

// ---------- 2. Gear (sample data) ----------
await section("Gear", async () => {
  const p = await open();
  check("gear: sample data renders tiles", await p.locator("#buckets .item-tile[data-id]").count() > 100);
  const inv = DEMO.characterInventories.data[TITAN].items.find(i => i.bucketHash !== SUBCLASS_BUCKET && i.itemInstanceId && i.bucketHash !== 215593132);
  const tile = '#buckets .item-tile[data-id="' + inv.itemInstanceId + '"]';
  const before = await p.locator("#buckets .item-tile").count();
  await p.click(tile); await p.click('#item-dialog [data-tag="favorite"]'); await p.keyboard.press("Escape");
  check("gear: Favorite marks the tile", /tag-favorite/.test(await p.getAttribute(tile, "class")));
  check("gear: tagging redraws one tile, not the page", await p.locator("#buckets .item-tile").count() === before);
  for (const t of ["keep", "infuse", "archive"]){
    await p.click(tile); await p.click('#item-dialog [data-tag="' + t + '"]');
    const pressed = await p.getAttribute('#item-dialog [data-tag="' + t + '"]', "aria-pressed"); await p.keyboard.press("Escape");
    check("tags: " + t + " marks the tile", pressed === "true" && new RegExp("tag-" + t).test(await p.getAttribute(tile, "class")) && await p.locator(tile + " .tile-badge.tag-" + t).count() === 1);
  }
  await p.selectOption("#tag-filter", "archive");
  check("tags: the tag filter shows only that tag", await p.locator("#buckets .item-tile[data-id]").count() === 1);
  await p.selectOption("#tag-filter", "");
  // PvE / PvP: their own marks, alongside a tag; both can be on.
  await p.click(tile); await p.click('#item-dialog [data-use="pvp"]'); await p.click('#item-dialog [data-use="pve"]');
  const both = [await p.getAttribute('#item-dialog [data-use="pve"]', "aria-pressed"), await p.getAttribute('#item-dialog [data-use="pvp"]', "aria-pressed"), await p.getAttribute('#item-dialog [data-tag="archive"]', "aria-pressed")].join();
  await p.click('#item-dialog [data-use="pve"]'); await p.keyboard.press("Escape");
  check("pve/pvp: marks sit alongside the tag; each button toggles its half", both === "true,true,true" && /tagged archive, for PvP/.test(await p.getAttribute(tile, "aria-label")) && await p.locator(tile + " .tile-use .use-pvp").count() === 1 && await p.locator(tile + " .tile-use .use-pve").count() === 0, both);
  await p.selectOption("#tag-filter", "pvp");
  check("pve/pvp: the filter menu shows PvP gear", await p.locator("#buckets .item-tile[data-id]").count() === 1);
  await p.selectOption("#tag-filter", "");
  await p.fill("#locker-search", "is:crucible"); await p.waitForTimeout(300);
  const pvpShown = await p.locator("#buckets .item-tile[data-id]:not([hidden])").count();
  await p.fill("#locker-search", "is:pve"); await p.waitForTimeout(300);
  check("pve/pvp: is:pvp (is:crucible) and is:pve search", pvpShown === 1 && await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() === 0);
  await p.fill("#locker-search", ""); await p.waitForTimeout(300);
  await p.click(tile); await p.fill("#item-note", "Quillwick roll"); await p.click("#note-form [type=submit]");
  check("notes: saving a note marks the tile", /Note saved/.test(await toastText(p)) && await p.locator(tile + " .tile-note").count() === 1 && /note: Quillwick roll/.test(await p.getAttribute(tile, "aria-label")));
  await p.keyboard.press("Escape");
  await p.fill("#locker-search", "quillwick"); await p.waitForTimeout(300);
  check("notes: search finds notes", await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() === 1);
  await p.fill("#locker-search", ""); await p.waitForTimeout(300);
  await p.selectOption("#tag-filter", "note");
  check("tags: Has a note filter", await p.locator("#buckets .item-tile[data-id]").count() === 1);
  await p.selectOption("#tag-filter", "");
  await p.click(tile); await p.click('#item-dialog [data-tag="favorite"]'); await p.keyboard.press("Escape");
  // Equip on / Move to (the emblem bar) close the popup, as DIM does; Lock keeps it open (redrawn).
  await p.click(tile); await p.click('#item-dialog .quick-acts [data-act="move"][data-to="vault"]'); await idle(p);
  const movedSay = await toastText(p);
  await p.click(tile);
  check("gear: Move to vault", /vault/i.test(movedSay) && /Vault/.test(await p.textContent("#item-dialog .dlg-sub")), movedSay);
  await p.click('#item-dialog .quick-acts [data-act="equip"][data-to="' + TITAN + '"]'); await idle(p);
  check("gear: Equip from the vault onto the Titan", await p.evaluate(id => document.querySelector('#buckets .item-tile[data-id="' + id + '"]').classList.contains("equipped"), inv.itemInstanceId), await toastText(p));
  await p.click(tile);
  const lockBefore = await p.getAttribute('#item-dialog [data-act="lock"]', "aria-label");
  await p.click('#item-dialog [data-act="lock"]'); await idle(p);
  check("gear: Lock toggles", (await p.getAttribute('#item-dialog [data-act="lock"]', "aria-label")) !== lockBefore);
  await p.keyboard.press("Escape");
  await p.fill("#locker-search", "zzzzqq"); await p.waitForTimeout(300);
  check("gear: search with no match says so", await p.isVisible("#search-empty"));
  // Sort menu: equipped first, then the chosen order; remembered.
  const slotNames = () => p.evaluate(() => { const sec = [...document.querySelectorAll("#buckets .bucket:not(.postmaster) .owner-group")].find(x => x.querySelectorAll(".item-tile[data-id]").length > 4); return [...sec.querySelectorAll(".item-tile[data-id]")].map(t => ({ id: t.dataset.id, name: t.getAttribute("aria-label").split(",")[0], eq: t.classList.contains("equipped") })); });
  await p.selectOption("#sort-by", "name");
  const byName = await slotNames(), rest = byName.filter(x => !x.eq).map(x => x.name);
  check("sort: Name sorts A to Z after the equipped item", byName[0].eq && rest.join("|") === rest.slice().sort((a, b) => a.localeCompare(b)).join("|"), rest.slice(0, 5).join(", "));
  await p.selectOption("#sort-by", "newest");
  const byNew = (await slotNames()).filter(x => !x.eq).map(x => x.id);
  check("sort: Newest puts the newest items first", byNew.join() === byNew.slice().sort((a, b) => b.length - a.length || (b > a ? 1 : -1)).join());
  await p.reload(); await p.waitForSelector("#locker-app:not([hidden])"); await p.waitForTimeout(600);
  check("sort: the choice is remembered", await p.inputValue("#sort-by") === "newest");
  await p.selectOption("#sort-by", "power");
  // Duplicates filter and compare.
  await p.fill("#locker-search", ""); await p.waitForTimeout(200);
  const counts = {}; allItems.filter(i => i.itemInstanceId).forEach(i => { counts[i.itemHash] = (counts[i.itemHash] || 0) + 1; });
  await p.click('.chip[data-value="dupes"]');
  const shown = await p.$$eval("#buckets .item-tile[data-id]", t => t.map(x => x.dataset.id));
  check("dupes: the Duplicates filter shows only items you own more than once", shown.length > 0 && shown.every(id => counts[hashOf(id)] >= 2), shown.length + " shown");
  const dupe = shown[0], n = counts[allItems.find(i => i.itemInstanceId === dupe).itemHash];
  await p.click('#buckets .item-tile[data-id="' + dupe + '"]');
  check("compare: the popup offers Compare N copies", (await p.textContent("#open-compare")) === "Compare " + n + " copies");
  await p.click("#open-compare");
  check("compare: one column per copy, focus on this one", await p.locator(".cmp thead th").count() === n && await p.evaluate(id => document.activeElement.dataset.cmpOpen === id, dupe));
  check("compare: values better or worse than the other copy are shaded", await p.locator(".cmp td.q4").count() > 0 && await p.locator(".cmp td.q0").count() > 0);
  check("compare: a scope chip offers similar items", await p.locator("[data-cmp-scope]").count() >= 2 && await p.getAttribute('[data-cmp-scope="same"]', "aria-pressed") === "true");
  // Sort by a stat: the best copy comes first; again: worst first.
  const sortKey = await p.getAttribute(".cmp tbody tr:last-child [data-cmp-sort]", "data-cmp-sort");
  const firstCol = () => p.getAttribute(".cmp thead th:nth-child(2) [data-cmp-open]", "data-cmp-open");
  const lastRow = () => p.$$eval(".cmp tbody tr:last-child td", t => t.map(x => +x.textContent.replace(/\D+/g, "") || 0));
  await p.click('[data-cmp-sort="' + sortKey + '"]');
  const best = await lastRow();
  await p.click('[data-cmp-sort="' + sortKey + '"]');
  const worst = await lastRow();
  check("compare: clicking a row name sorts by it, again reverses", await p.getAttribute('th:has([data-cmp-sort="' + sortKey + '"])', "aria-sort") !== null && best.join() === worst.slice().reverse().join() && await p.evaluate(k => document.activeElement.dataset.cmpSort === k, sortKey), best + " / " + worst);
  // Act on one copy without leaving.
  const col = await firstCol();
  await p.click('[data-cmp-tag="junk"][data-cmp-id="' + col + '"]');
  check("compare: Junk on a column tags that copy, popup stays", await p.getAttribute('[data-cmp-tag="junk"][data-cmp-id="' + col + '"]', "aria-pressed") === "true" && /tag-junk/.test(await p.getAttribute('#buckets .item-tile[data-id="' + col + '"]', "class")) && await p.evaluate(() => document.getElementById("item-dialog").dataset.view) === "compare");
  await p.click('[data-cmp-tag="junk"][data-cmp-id="' + col + '"]');
  await p.click('[data-cmp-lock="' + col + '"]'); await idle(p);
  check("compare: Lock on a column locks that copy, popup stays", await p.getAttribute('[data-cmp-lock="' + col + '"]', "aria-pressed") !== null && await p.evaluate(() => document.getElementById("item-dialog").dataset.view) === "compare", await toastText(p));
  check("compare: perks show as icons with our God Roll ringed", await p.locator(".cmp .cmp-perk-ico").count() > 0);
  const v = await axe(p); check("compare passes axe", !v.length, v.join(", "));
  check("compare: on wide screens it's a bottom drawer, not modal, and the page makes room for it", await p.evaluate(() => { const d = document.getElementById("item-dialog"), r = d.getBoundingClientRect(); return !d.matches(":modal") && d.classList.contains("drawer") && Math.abs(r.bottom - innerHeight) < 2 && Math.abs(parseFloat(document.body.style.paddingBottom) - r.height) < 2; }));
  check("compare: on desktop the popup widens to fit every copy, no sideways scroll", await p.evaluate(() => { const d = document.getElementById("item-dialog"), sc = d.querySelector(".cmp-scroll"); return d.getBoundingClientRect().width > 460 && sc.scrollWidth <= sc.clientWidth; }));
  const other = await p.$$eval("[data-cmp-open]", b => b.map(x => x.dataset.cmpOpen));
  const target = other.find(x => x !== dupe);
  await p.click('[data-cmp-open="' + target + '"]');
  check("compare: Open goes to that copy, as a normal popup", await p.evaluate(() => { const d = document.getElementById("item-dialog"); return d.matches(":modal") && !d.classList.contains("drawer"); }) && await p.evaluate(() => document.getElementById("item-dialog").dataset.item) === target);
  await p.click("#open-compare");
  // A tile just under the pinned header, above the drawer.
  const above = await p.evaluate(() => {
    const head = document.getElementById("locker-head").getBoundingClientRect().bottom, t = document.querySelector("#buckets .item-tile[data-id]");
    window.scrollBy(0, t.getBoundingClientRect().top - head - 20);
    return t.dataset.id;
  });
  await p.click('#buckets .item-tile[data-id="' + above + '"]');
  check("compare drawer: clicking gear above it opens that item", await p.evaluate(() => { const d = document.getElementById("item-dialog"); return d.open && d.matches(":modal") && !!d.dataset.item; }));
  await p.keyboard.press("Escape");
  check("compare drawer: closing leaves no padding behind", await p.evaluate(() => !document.getElementById("item-dialog").open && !document.body.style.paddingBottom));
  await p.click('#buckets .item-tile[data-id="' + dupe + '"]'); await p.click("#open-compare");
  await p.keyboard.press("Escape");
  check("compare drawer: Escape closes it", await p.evaluate(() => !document.getElementById("item-dialog").open));
  await p.click('.chip[data-value="dupes"]');
  // Organizer: the table view.
  await p.fill("#locker-search", ""); await p.waitForTimeout(200);
  await p.click("#table-toggle"); await p.waitForSelector(".org");
  const rowsN = () => p.locator(".org tbody tr").count();
  check("organizer: Table lists every weapon with its details", await rowsN() > 50 && /Perks/.test(await p.textContent(".org thead")) && await p.getAttribute("#table-toggle", "aria-pressed") === "true");
  await p.click('[data-org-sort="name"]');
  const names = await p.$$eval(".org tbody th", t => t.map(x => x.textContent));
  check("organizer: clicking a column sorts by it", names.join("|") === names.slice().sort((a, b) => a.localeCompare(b)).join("|") && await p.getAttribute('th:has([data-org-sort="name"])', "aria-sort") === "ascending");
  await p.click('[data-org-kind="armor"]'); await p.click('[data-org-sort="total"]');
  const totals = await p.$$eval('.org tbody tr', r => r.map(x => +x.children[13].textContent));
  check("organizer: armor shows stats and sorts by total, highest first", totals.length > 30 && totals.every((t, k) => k === 0 || t <= totals[k - 1]), totals.slice(0, 5).join(","));
  await p.fill("#locker-search", "class:titan"); await p.waitForTimeout(350);
  const titanRows = await rowsN();
  check("organizer: search filters the table and the bulk bar acts on it", titanRows > 0 && titanRows < totals.length && (await p.textContent(".bulk-count")).startsWith(titanRows + " item"));
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click("#org-csv")]);
  const csvFile = path.join(path.dirname(fileURLToPath(import.meta.url)), ".org-test.csv"); await dl.saveAs(csvFile);
  const csv = fs.readFileSync(csvFile, "utf8"); fs.unlinkSync(csvFile);
  check("organizer: Export CSV saves what's shown", /^rallyflag-armor-\d{4}-\d\d-\d\d\.csv$/.test(dl.suggestedFilename()) && csv.trim().split("\r\n").length === titanRows + 1 && /Name,Type,Power/.test(csv), dl.suggestedFilename());
  let tv = await axe(p); check("organizer passes axe", !tv.length, tv.join(", "));
  await p.click(".org-name"); check("organizer: a name opens the item", await p.evaluate(() => document.getElementById("item-dialog").open)); await p.keyboard.press("Escape");
  await p.fill("#locker-search", ""); await p.click("#table-toggle"); await p.waitForSelector("#buckets .item-tile[data-id]");
  // Compact layout: Farming mode and Junk cleanup sit behind Tools.
  check("layout: Farming and Junk cleanup start folded behind Tools", await p.isHidden("#farm-row") && await p.getAttribute("#tools-btn", "aria-expanded") === "false");
  await p.click("#tools-btn");
  await p.click("[data-farm]");
  check("layout: Tools opens them; the button says when farming is on", await p.isVisible("#farm-row") && /farming on/.test(await p.textContent("#tools-btn")));
  await p.click("[data-farm]"); await p.click("#tools-btn");
  check("gear: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2b. Search filters and bulk actions (sample data) ----------
await section("Search filters", async () => {
  const p = await open();
  const shownIds = () => p.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id));
  const q = async text => { await p.fill("#locker-search", text); await p.waitForTimeout(350); return shownIds(); };
  const weapons = await q("is:weapon"), armor = await q("is:armor"), all = await q("");
  check("filters: is:weapon and is:armor split everything", weapons.length > 50 && armor.length > 40 && weapons.length + armor.length === all.length && !weapons.some(id => armor.includes(id)), weapons.length + "+" + armor.length + "/" + all.length);
  const locked = await q("is:locked"), notLocked = await q("-is:locked");
  check("filters: -is:locked is the rest", locked.length && locked.length + notLocked.length === all.length && (await q("not:locked")).length === notLocked.length);
  const solar = await q("is:solar"), voidW = await q("is:void"), either = await q("is:solar or is:void");
  check("filters: or combines", either.length === solar.length + voidW.length && solar.length > 0);
  const grouped = await q("(is:solar or is:void) slot:energy");
  check("filters: brackets and slot:", grouped.length > 0 && grouped.length < either.length && grouped.every(id => either.includes(id)));
  const hi = await q("stat:total:>=60"), power = await q("power:>=450");
  const totals = Object.fromEntries(Object.entries(DEMO.itemComponents.stats.data).map(([id, s]) => [id, Object.values(s.stats).reduce((t, x) => t + x.value, 0)]));
  check("filters: stat:total and power: compare numbers", hi.length && hi.every(id => totals[id] >= 60) && power.every(id => DEMO.itemComponents.instances.data[id].primaryStat.value >= 450), hi.length + " / " + power.length);
  check("filters: perk: matches perks you have or can switch to", (await q("perk:outlaw")).length > 0 && (await q('type:"hand cannon"')).length > 0);
  check("filters: in:vault", (await q("in:vault")).every(id => DEMO.profileInventory.data.items.some(i => i.itemInstanceId === id)));
  await q("is:nonsense");
  check("filters: an unknown filter is named and ignored", /Not a filter: is:nonsense/.test(await p.textContent("#search-hint")) && (await shownIds()).length === all.length);
  // Suggestions: arrows + Enter.
  await p.fill("#locker-search", ""); await p.type("#locker-search", "is:dup"); await p.waitForTimeout(250);
  check("suggestions: typing offers filters", await p.getAttribute("#locker-search", "aria-expanded") === "true" && (await p.textContent("#search-suggest")).includes("is:dupe"));
  await p.keyboard.press("ArrowDown"); const ad = await p.getAttribute("#locker-search", "aria-activedescendant"); await p.keyboard.press("Enter"); await p.waitForTimeout(300);
  check("suggestions: arrow and Enter pick one", ad === "sg-0" && await p.inputValue("#locker-search") === "is:dupe " && await p.getAttribute("#locker-search", "aria-expanded") === "false");
  await p.type("#locker-search", "perk:kill"); await p.waitForTimeout(250);
  check("suggestions: perk names after perk:", /perk:"kill clip"/.test(await p.textContent("#search-suggest")));
  await p.keyboard.press("Escape");
  check("suggestions: Escape closes the list, keeps the text", await p.isHidden("#search-suggest") && /perk:kill/.test(await p.inputValue("#locker-search")));
  await p.click("#search-help-btn");
  check("filters help: opens with examples", await p.isVisible("#search-help") && await p.getAttribute("#search-help-btn", "aria-expanded") === "true");
  let v = await axe(p); check("filters help, hint and suggestions pass axe", !v.length, v.join(", "));
  await p.click('#search-help [data-search="is:weapon is:junk"]'); await p.waitForTimeout(300);
  check("filters help: an example runs its search", await p.inputValue("#locker-search") === "is:weapon is:junk");
  await p.click("#search-help-btn");
  // Bulk: tag, lock, move what's shown.
  const vaultWeapons = await q("in:vault is:weapon is:legendary -is:locked");
  check("bulk: the bar shows for a search", await p.isVisible("#bulk-row") && (await p.textContent("#bulk-row")).includes(vaultWeapons.length + " items shown"));
  v = await axe(p); check("bulk bar passes axe", !v.length, v.join(", "));
  await p.selectOption("#bulk-tag", "infuse"); await p.click("#bulk-tag-go");
  check("bulk: more than 5 asks first", /Tap again/.test(await p.textContent("#bulk-tag-go")));
  await p.click("#bulk-tag-go"); await p.waitForTimeout(300);
  const tags = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_tags")));
  check("bulk: tags everything shown", vaultWeapons.every(id => tags[id] === "infuse") && (await q("is:infuse")).length === vaultWeapons.length);
  await q("is:infuse"); await p.click("#bulk-lock"); await p.click("#bulk-lock"); await idle(p);
  check("bulk: locks everything shown", (await q("is:infuse is:locked")).length === vaultWeapons.length, await toastText(p));
  const few = (await q("is:infuse")).slice(0, 4);
  await q("is:infuse power:>=" + Math.max(...few.map(id => DEMO.itemComponents.instances.data[id].primaryStat.value)));
  const moving = await shownIds();
  await p.waitForTimeout(1800); await idle(p); // the re-sync after locking
  await p.selectOption("#bulk-move", TITAN); await p.click("#bulk-move-go");
  if (/Tap again/.test(await p.textContent("#bulk-move-go"))) await p.click("#bulk-move-go");
  await idle(p);
  check("bulk: moves what's shown to a character (full slots make room)", moving.length > 0 && /Moved [1-9]\d* items?/.test(await toastText(p)) && (await q("is:infuse in:titan")).length >= 1, await toastText(p));
  check("search: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2c. Perks and mods in the item popup (mocked Bungie) ----------
await section("Perks and mods", async () => {
  const p = await open({ real: true });
  const reuse = DEMO.itemComponents.reusablePlugs.data;
  const w = DEMO.characterInventories.data[TITAN].items.find(i => reuse[i.itemInstanceId] && [1498876634, 2465295065, 953998645].includes(i.bucketHash));
  await p.click('#buckets .item-tile[data-id="' + w.itemInstanceId + '"]');
  const alt = p.locator("#item-dialog .perk-dot.alt").first();
  const h = await alt.getAttribute("data-plug"), k = await alt.getAttribute("data-socket");
  await alt.click();
  check("perks: a perk you can switch to offers Use", await p.isVisible("#plug-use"));
  p.calls.length = 0;
  await p.click("#plug-use"); await idle(p);
  const ins = p.calls.find(c => c.ep === "InsertSocketPlugFree");
  check("perks: Use sends InsertSocketPlugFree for that socket", ins && String(ins.body.plug.plugItemHash) === h && String(ins.body.plug.socketIndex) === k && ins.body.itemId === w.itemInstanceId && ins.body.characterId === TITAN, JSON.stringify(ins && ins.body));
  check("perks: the popup shows it as the perk on", await p.locator('#item-dialog .perk-dot.sel[data-plug="' + h + '"]').count() === 1);
  await p.keyboard.press("Escape");
  const helm = DEMO.characterEquipment.data[TITAN].items.find(i => i.bucketHash === 3448274439);
  await p.click('#buckets .item-tile[data-id="' + helm.itemInstanceId + '"]');
  await p.locator("#item-dialog .mod-sq.empty").first().click();
  const choices = await p.locator("[data-mod-pick]").count();
  check("mods: an empty mod socket lists mods for it", choices > 3 && !/Locked Armor Mod/.test(await p.textContent("#plug-change")), String(choices));
  let v = await axe(p); check("mods: the mod list passes axe", !v.length, v.join(", "));
  await p.evaluate(() => document.querySelector("[data-mod-pick]").focus());
  await p.evaluate(() => document.getElementById("locker-refresh").click()); // a re-sync redraws the popup
  await p.waitForTimeout(500); await idle(p);
  check("mods: a re-sync keeps the mod list open and focus in it", await p.locator("[data-mod-pick]").count() === choices && await p.evaluate(() => !!document.activeElement.dataset.modPick));
  const mod = await p.locator("[data-mod-pick]").nth(1).getAttribute("data-mod-pick"), sock = await p.getAttribute("#item-dialog .mod-sq.empty >> nth=0", "data-socket");
  p.calls.length = 0;
  await p.locator("[data-mod-pick]").nth(1).click(); await idle(p);
  const put = p.calls.find(c => c.ep === "InsertSocketPlugFree");
  check("mods: picking one puts it in that socket", put && String(put.body.plug.plugItemHash) === mod && String(put.body.plug.socketIndex) === sock && await p.locator('#item-dialog .mod-sq[data-plug="' + mod + '"]').count() === 1, JSON.stringify(put && put.body));
  await p.keyboard.press("Escape");
  // A vault item moves to a character first.
  const vw = DEMO.profileInventory.data.items.find(i => reuse[i.itemInstanceId] && Object.values(reuse[i.itemInstanceId].plugs).some(l => l.length > 1 && l.length < 5));
  check("perks: the sample has a vault item to switch", !!vw);
  if (vw){
    await p.click('#buckets .item-tile[data-id="' + vw.itemInstanceId + '"]');
    await p.locator("#item-dialog .perk-dot.alt").first().click();
    check("perks: a vault item says it moves first", /moves to your/.test(await p.textContent("#plug-change")));
    p.calls.length = 0; await p.click("#plug-use"); await idle(p);
    check("perks: then moves it and switches", p.calls[0] && p.calls[0].ep === "TransferItem" && p.calls.some(c => c.ep === "InsertSocketPlugFree" && c.body.itemId === vw.itemInstanceId), JSON.stringify(p.calls.map(c => c.ep)));
    await p.keyboard.press("Escape");
  }
  check("perks: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2d. Wish lists (sample data) ----------
await section("Wish list", async () => {
  const p = await open();
  const reuse = DEMO.itemComponents.reusablePlugs.data;
  const w = DEMO.characterInventories.data[TITAN].items.find(i => reuse[i.itemInstanceId] && [1498876634, 2465295065, 953998645].includes(i.bucketHash));
  const tile = '#buckets .item-tile[data-id="' + w.itemInstanceId + '"]';
  await p.click(tile);
  const onCopy = await p.$$eval("#item-dialog .perk-col", cs => cs.map(c => c.querySelector(".perk-dot.sel").getAttribute("title")));
  await p.click("#wish-add"); await p.waitForSelector(".wish-col", { timeout: 30000 });
  const heads = await p.$$eval(".wish-col-h", h => h.map(x => x.textContent));
  const counts = await p.$$eval(".wish-col", c => c.map(x => x.querySelectorAll("[data-wish-perk]").length));
  check("wish: a generic copy lists every perk the weapon can roll, per column", heads.length >= 4 && counts.filter(n => n >= 2).length >= 3 && await p.evaluate(() => document.activeElement.id === "dlg-name"), heads.join(", ") + " / " + counts.join(","));
  check("wish: on desktop every column, Masterwork included, sits on one row", await p.evaluate(() => new Set([...document.querySelectorAll(".wish-col")].map(c => Math.round(c.getBoundingClientRect().top))).size === 1));
  // The trait this copy has, or another from that column (any of them will do).
  const trait = onCopy[onCopy.length - 2], col = await p.getAttribute('[data-wish-perk="' + trait + '"]', "data-wish-col");
  const others = await p.$$eval('[data-wish-col="' + col + '"]', b => b.map(x => x.dataset.wishPerk));
  const alsoOk = others.find(x => x !== trait);
  await p.click('[data-wish-perk="' + trait + '"]'); await p.click('[data-wish-perk="' + alsoOk + '"]');
  check("wish: picks are pressed and the count of matching copies updates", await p.locator('.wish-perk[aria-pressed="true"]').count() === 2 && /^1 of your 1 copy has this roll/.test(await p.textContent("#wish-count")), await p.textContent("#wish-count"));
  let v = await axe(p); check("wish: the generic weapon passes axe", !v.length, v.join(", "));
  await p.click("#wish-save");
  check("wish: saving says how many copies have it", /Wish-list roll saved\. 1 of your copies has it/.test(await toastText(p)), await toastText(p));
  check("wish: back on the copy, the roll shows as had and the perk is ringed", /This copy has it/.test(await p.textContent(".wish-roll")) && / or /.test(await p.textContent(".wish-roll")) && await p.locator("#item-dialog .perk-dot.wished").count() >= 1 && await p.evaluate(() => document.activeElement.id === "wish-add"));
  await p.keyboard.press("Escape");
  check("wish: a full match fills the green bar on the tile", await p.locator(tile + " .tile-wish.full").count() === 1 && /matches your wish list/.test(await p.getAttribute(tile, "aria-label")));
  await p.fill("#locker-search", "is:wishlist"); await p.waitForTimeout(300);
  check("wish: is:wishlist finds it", await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() === 1);
  await p.fill("#locker-search", ""); await p.waitForTimeout(200);
  await p.selectOption("#tag-filter", "wish");
  check("wish: the filter menu has Wish-list match", await p.locator("#buckets .item-tile[data-id]").count() === 1);
  await p.selectOption("#tag-filter", "");
  // Edit: picks come back; add a barrel this copy doesn't have.
  await p.click(tile); await p.click("[data-wish-edit]"); await p.waitForSelector(".wish-col");
  check("wish: Edit brings the picks back", (await p.$$eval('.wish-perk[aria-pressed="true"]', b => b.map(x => x.dataset.wishPerk))).sort().join() === [trait, alsoOk].sort().join());
  const barrel = (await p.$$eval('[data-wish-col="0"]', b => b.map(x => x.dataset.wishPerk))).find(x => x !== onCopy[0]);
  await p.click('[data-wish-perk="' + barrel + '"]');
  check("wish: a perk no copy has drops the count to 0", /^0 of your 1/.test(await p.textContent("#wish-count")));
  await p.click("#wish-save");
  check("wish: the copy now says what it's missing", /Has 1 of 2/.test(await p.textContent(".wish-roll")) && await p.locator(".wish-roll").count() === 1);
  await p.keyboard.press("Escape");
  check("wish: a part match shows a half-full amber bar and says so", await p.locator(tile + ' .tile-wish:not(.full)[style*="--w:50%"]').count() === 1 && /has 1 of 2 wish-list picks/.test(await p.getAttribute(tile, "aria-label")));
  await p.fill("#locker-search", "wish:>=1 -is:wishlist"); await p.waitForTimeout(300);
  check("wish: wish:>=1 -is:wishlist finds part matches", await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() === 1);
  await p.fill("#locker-search", ""); await p.waitForTimeout(200);
  await p.click(tile);
  // Masterwork: a last column with only this weapon's stats; the copy's stat counts at any tier.
  await p.click("[data-wish-edit]"); await p.waitForSelector(".wish-col");
  const mwHead = await p.textContent(".wish-col:last-child .wish-col-h");
  const mw = await p.$$eval(".wish-col:last-child [data-wish-perk]", b => b.map(x => ({ n: x.dataset.wishPerk, mine: x.textContent.includes("on a copy you own") })));
  check("wish: a Masterwork column lists this weapon's stats, the copy's own marked", mwHead === "Masterwork" && mw.length >= 3 && mw.filter(x => x.mine).length === 1 && mw.length <= 6, JSON.stringify(mw));
  await p.click('[data-wish-perk="' + barrel + '"]'); // back to a roll the copy has
  await p.click('[data-wish-perk="' + mw.find(x => x.mine).n + '"]');
  check("wish: the copy's masterwork stat keeps the match", /^1 of your 1/.test(await p.textContent("#wish-count")));
  await p.click('[data-wish-perk="' + mw.find(x => x.mine).n + '"]'); await p.click('[data-wish-perk="' + mw.find(x => !x.mine).n + '"]');
  check("wish: another masterwork stat doesn't match", /^0 of your 1/.test(await p.textContent("#wish-count")));
  await p.click("#wish-cancel");
  check("wish: the popup shows the copy's masterwork stat and tier", /Masterwork/.test(await p.textContent("#item-dialog .dlg-body")) && /^(?:[A-Z][a-z]+ ?)+(Tier \d+ of 10|Fully masterworked)/.test(await p.textContent("#item-dialog .mw-row")), await p.textContent("#item-dialog .mw-row"));
  const del = p.locator("[data-wish-del]"); await del.click(); await del.click();
  await p.keyboard.press("Escape");
  check("wish: Delete (two taps) removes the roll and the badge", await p.locator(tile + " .tile-wish").count() === 0 && await p.evaluate(() => localStorage.getItem("rallyflag_locker_wishes")) === "{}");
  check("wish: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2d1. Make room (a full slot sends a spare to the vault, as DIM does) ----------
await section("Active character", async () => {
  const [, HUNTER, WARLOCK] = DEMO.profile.data.characterIds;
  // Real path: the Hunter was played last; the page was left on the vault.
  let newest = HUNTER;
  const played = p => { for (const id of Object.keys(p.characters.data)) p.characters.data[id].dateLastPlayed = id === newest ? "2026-12-17T20:00:00Z" : "2026-12-10T20:00:00Z"; };
  const p = await open({ real: true, profile: played, clock: true, width: 390 });
  const shown = () => p.evaluate(() => (document.querySelector('#owner-grid [aria-pressed="true"]') || {}).dataset.owner);
  check("active: the Locker opens on the character played last", await shown() === HUNTER, await shown());
  const centred = () => p.evaluate(() => { const g = document.getElementById("owner-grid"), c = g.querySelector('[aria-pressed="true"]'); return Math.abs(c.offsetLeft + c.offsetWidth / 2 - (g.scrollLeft + g.clientWidth / 2)) < 2; });
  check("carousel: on a phone the cards scroll sideways with the shown one in the middle", await p.evaluate(() => getComputedStyle(document.getElementById("owner-grid")).display === "flex") && await centred());
  // In game, the player switches to the Warlock: within a minute the Locker follows.
  newest = WARLOCK; const before = p.calls.length;
  await p.clock.fastForward(61000); await p.waitForTimeout(2500);
  check("active: a minute later it checks with a characters-only call and follows the new character", p.calls.slice(before).some(c => /components=200$/.test(c.body)) && await shown() === WARLOCK && /Warlock, the character you're playing/.test(await toastText(p)), (await shown()) + " | " + await toastText(p));
  const full = () => p.calls.filter(c => c.ep === "Profile" && !/components=200$/.test(c.body)).length, light = () => p.calls.filter(c => /components=200$/.test(c.body)).length;
  const f0 = full(), l0 = light();
  await p.clock.fastForward(61000); await p.waitForTimeout(1500);
  check("active: no change, no reload", light() === l0 + 1 && full() === f0 && await shown() === WARLOCK, (light() - l0) + " light, " + (full() - f0) + " full");
  // Swiping the row picks the card that lands in the middle.
  await p.evaluate(() => { const g = document.getElementById("owner-grid"); g.scrollBy({ left: g.clientWidth * 0.55, behavior: "instant" }); });
  await p.clock.fastForward(1000); await p.waitForTimeout(600);
  check("carousel: swiping the cards picks the one that lands in the middle", await shown() === "vault" && await centred(), await shown());
  // Tapping a card at the edge brings it to the middle and shows it.
  await p.evaluate(id => document.querySelector('#owner-grid [data-owner="' + id + '"]').click(), HUNTER);
  await p.clock.fastForward(1000); await p.waitForTimeout(800);
  check("carousel: tapping a card at the edge brings it to the middle", await shown() === HUNTER && await centred(), await shown());
  // Character + vault on a phone: each slot's vault under the character.
  await p.click("#search-help-btn"); await p.click("#pair-toggle"); await p.waitForTimeout(400); // phones: the toggles sit behind Filters
  const ph = await p.evaluate(h => ({ vaults: document.querySelectorAll("#buckets .pair-vault").length, slots: document.querySelectorAll("#buckets .char-slot").length,
    mine: [...document.querySelectorAll("#buckets .char-slot .item-tile[data-id]")].length, vaultTiles: document.querySelectorAll("#buckets .pair-vault .item-tile[data-id]").length }), HUNTER);
  check("pair: Character + vault on a phone shows the character and each slot's vault together", await p.getAttribute("#pair-toggle", "aria-pressed") === "true" && ph.vaults === ph.slots && ph.vaults > 0 && ph.vaultTiles > 0 && ph.mine > 0, JSON.stringify(ph));
  const a = await axe(p); check("pair: phone layout passes axe", !a.length, a.join(", "));
  check("active: no script errors", !p.errors.length, p.errors.join(" | "));
  await p.context_.close();
  // Wide: one row per slot (the character, then the vault beside it); the cards pick the character.
  const w = await open({});
  await w.click("#pair-toggle"); await w.waitForTimeout(400);
  const rows = await w.evaluate(() => ({ rows: document.querySelectorAll("#buckets .pair-row").length, cells: document.querySelectorAll("#buckets .pair-row .char-slot").length,
    owner: (document.querySelector("#buckets .pair-row .char-slot") || {}).dataset.owner, side: (() => { const r = document.querySelector("#buckets .pair-row"); if (!r) return false; const c = r.querySelector(".all-chars").getBoundingClientRect(), v = r.querySelector(".vault-all").getBoundingClientRect(); return v.left >= c.right && Math.abs(v.top - c.top) < 20; })() }));
  check("pair: wide Character + vault is one row per slot, the character beside its vault", rows.rows > 0 && rows.cells === rows.rows && rows.owner === TITAN && rows.side, JSON.stringify(rows));
  await w.click('#owner-grid [data-owner="' + WARLOCK + '"]'); await w.waitForTimeout(400);
  check("pair: clicking a character card shows that character", await w.evaluate(() => document.querySelector("#buckets .pair-row .char-slot").dataset.owner) === WARLOCK && await w.getAttribute('#owner-grid [data-owner="' + WARLOCK + '"]', "aria-pressed") === "true");
  const wa = await axe(w); check("pair: wide layout passes axe", !wa.length, wa.join(", "));
  await w.click("#pair-toggle"); await w.waitForTimeout(400);
  check("pair: turning it off shows every character again", await w.evaluate(() => !document.querySelector("#buckets .pair-row") && document.querySelectorAll("#owner-grid button.owner-card").length === 0));
  check("pair: no script errors (wide)", !w.errors.length, w.errors.join(" | "));
  await w.context_.close();
});

await section("Phone layout", async () => {
  // Phones: gear first. The heading is for screen readers only; filters,
  // sort and the actions fold behind "Filters"; each character's postmaster
  // is a slot in its inventory (first and red when nearly full).
  const PM = 215593132;
  let fill = false;
  const grow = pr => { if (!fill) return; const inv = pr.characterInventories.data[TITAN].items, pm = inv.filter(i => i.bucketHash === PM);
    for (let n = 0; inv.filter(i => i.bucketHash === PM).length < 19; n++) inv.push(Object.assign({}, pm[n % pm.length], { itemInstanceId: "69175299000009" + String(n).padStart(5, "0") })); };
  const p = await open({ real: true, width: 390, profile: grow });
  const lay = () => p.evaluate(() => ({ h1: (document.querySelector("h1") || {}).offsetWidth, chips: !!(document.querySelector(".locker-controls > .chip-line") || {}).offsetParent,
    bar: !!document.querySelector("#buckets .postmaster:not(.char-pm)"), pm: [...document.querySelectorAll("#buckets .char-pm")].map(s => s.querySelector("h2").textContent),
    first: (document.querySelector("#buckets > *") || {}).className || "", pmTiles: document.querySelectorAll("#buckets .char-pm .pm-tile").length }));
  let l = await lay();
  check("phone: the heading is there for screen readers but takes no room", l.h1 <= 1 && await p.locator("h1").count() === 1, JSON.stringify(l));
  check("phone: filters and actions are folded away until Filters is pressed", !l.chips && await p.getAttribute("#search-help-btn", "aria-expanded") === "false");
  await p.click("#search-help-btn"); await p.waitForTimeout(200);
  check("phone: Filters shows the chips, sort and actions", await p.evaluate(() => document.body.classList.contains("controls-open")) && (await lay()).chips && await p.getAttribute("#search-help-btn", "aria-expanded") === "true");
  await p.click('[data-value="exotic"]'); await p.waitForTimeout(300);
  check("phone: the Filters button counts the filters that are on", /1/.test(await p.textContent("#search-help-btn .fb-n")) && /1 on/.test(await p.textContent("#search-help-btn")), await p.textContent("#search-help-btn"));
  await p.click('[data-value="exotic"]'); await p.click("#search-help-btn"); await p.waitForTimeout(300);
  check("phone: no filters on, no count", (await p.textContent("#search-help-btn .fb-n")) === "");
  // Views: one switcher instead of six tabs (fewer choices on the first screen).
  check("views: a phone shows one view switcher, the six tabs folded away", await p.isVisible("#view-switch") && await p.isHidden("#view-tabs") && /Gear/.test(await p.textContent("#view-switch")));
  await p.click("#view-switch"); await p.waitForTimeout(200);
  check("views: the switcher opens the views as a list, focus on the current one", await p.isVisible("#view-tabs") && await p.getAttribute("#view-switch", "aria-expanded") === "true" && await p.evaluate(() => document.activeElement.id) === "tab-gear");
  await p.keyboard.press("Escape"); await p.waitForTimeout(200);
  check("views: Escape folds the list and returns to the switcher", await p.isHidden("#view-tabs") && await p.evaluate(() => document.activeElement.id) === "view-switch");
  await p.click("#view-switch"); await p.click("#tab-loadouts"); await p.waitForTimeout(400);
  check("views: picking one shows it, names it and folds the list", await p.isVisible("#view-loadouts") && /Loadouts/.test(await p.textContent("#view-switch")) && await p.isHidden("#view-tabs"));
  await p.click("#view-switch"); await p.click("#tab-gear"); await p.waitForTimeout(400);
  // Item popup (DIM mobile): "Equip on" and "Move to" rows of character emblems + the vault, then More, at the bottom of the sheet.
  await p.click("#buckets .item-tile[data-id]:not(.equipped)"); await p.waitForTimeout(500);
  const qa = await p.evaluate(() => { const bar = document.querySelector("#item-dialog .quick-acts"), r = bar.getBoundingClientRect();
    return { eq: bar.querySelectorAll('[data-act="equip"]').length, mv: bar.querySelectorAll('[data-act="move"]').length, vault: !!bar.querySelector('[data-to="vault"]'), more: !!bar.querySelector("#act-toggle"),
      oneLine: new Set([...bar.querySelectorAll("button")].map(b => Math.round(b.getBoundingClientRect().top))).size === 1, bottom: Math.round(innerHeight - r.bottom), here: bar.querySelector('[data-act="move"][aria-disabled="true"]') && bar.querySelector('[data-act="move"][aria-disabled="true"]').dataset.to }; });
  check("popup (phone): Equip on and Move to rows (each character + the vault) and More sit on one line at the bottom", qa.eq === 3 && qa.mv === 4 && qa.vault && qa.more && qa.oneLine && qa.bottom >= 0 && qa.bottom < 10 && qa.here === TITAN, JSON.stringify(qa));
  // axe's target-size counts a button half under the pinned bar as too small; that depends on where the sheet is scrolled, so check it scrolled to the end.
  await p.evaluate(() => { const d = document.getElementById("item-dialog"); d.scrollTop = d.scrollHeight; }); await p.waitForTimeout(200);
  const pa = await axe(p); check("popup (phone): the sheet passes axe", !pa.length, pa.join(", "));
  const qBefore = p.calls.length;
  await p.click('#item-dialog .quick-acts [data-act="equip"][data-to="' + TITAN + '"]');
  const card = await p.evaluate(() => { const t = document.getElementById("locker-toast"), r = t.getBoundingClientRect(); return { open: document.getElementById("item-dialog").open, item: t.classList.contains("with-item"), busy: t.classList.contains("busy"), icon: !!t.querySelector(".toast-icon"), full: Math.round(r.width) === innerWidth }; });
  check("popup (phone): a tap closes the sheet and a full-width card shows the item while Bungie works", !card.open && card.item && card.busy && card.icon && card.full, JSON.stringify(card));
  await idle(p);
  check("popup (phone): the card then says it's done", p.calls.slice(qBefore).some(c => c.ep === "EquipItem") && /Equipped .* on your Titan/.test(await toastText(p)) && await p.evaluate(() => document.getElementById("locker-toast").classList.contains("ok")), await toastText(p));
  // Vault: grouped by type (default) or one grid, as in DIM.
  await p.evaluate(() => document.querySelector('#owner-grid [data-owner="vault"]').click()); await p.waitForTimeout(1000);
  const rows = () => p.evaluate(() => ({ labels: document.querySelectorAll("#buckets .vault-class-label").length, flat: document.querySelectorAll("#buckets .vault-class.flat").length, slots: document.querySelectorAll("#buckets .bucket:not(.postmaster)").length }));
  const g1 = await rows();
  await p.click("#search-help-btn"); await p.selectOption("#group-by", "none"); await p.click("#search-help-btn"); await p.waitForTimeout(400);
  const g2 = await rows();
  check("vault: grouped by type by default; One grid shows each slot's vault as one grid", g1.labels > g1.slots && !g1.flat && !g2.labels && g2.flat === g2.slots, JSON.stringify([g1, g2]));
  check("vault: the choice is remembered", await p.evaluate(() => localStorage.getItem("rallyflag_locker_group")) === "none");
  await p.click("#search-help-btn"); await p.selectOption("#group-by", "type"); await p.click("#search-help-btn"); await p.waitForTimeout(400);
  await p.evaluate(id => document.querySelector('#owner-grid [data-owner="' + id + '"]').click(), TITAN); await p.waitForTimeout(1000);
  // Weapons / Armor / Inventory along the bottom, as DIM mobile.
  const kinds = () => p.evaluate(() => [...document.querySelectorAll("#buckets .bucket:not([hidden]) h2")].map(h => h.textContent));
  let k = await kinds();
  check("tabs: a phone opens on Weapons, with Armor and Inventory along the bottom", await p.isVisible("#phone-tabs") && await p.getAttribute('[data-ptab="weapons"]', "aria-pressed") === "true" &&
    k.length === 3 && k.every(h => /Weapons/.test(h)) && !l.bar && !l.pm.length, JSON.stringify(k));
  check("tabs: Inventory shows how many items wait in the postmaster", /5/.test(await p.textContent('[data-ptab="inventory"] .pt-n')) && /postmaster 5 of 21/.test(await p.textContent('[data-ptab="inventory"]')));
  await p.click('[data-ptab="armor"]'); await p.waitForTimeout(300);
  k = await kinds();
  check("tabs: Armor shows only armor", k.length === 5 && !k.some(h => /Weapons/.test(h)), JSON.stringify(k));
  await p.fill("#locker-search", "is:weapon"); await p.waitForTimeout(800);
  k = await kinds();
  check("tabs: a search looks through weapons and armor, whichever tab is on", k.some(h => /Weapons/.test(h)) && await p.getAttribute('[data-ptab="armor"]', "aria-pressed") === "false", JSON.stringify(k));
  await p.fill("#locker-search", ""); await p.waitForTimeout(800);
  check("tabs: clearing the search goes back to the tab", (await kinds()).length === 5 && await p.getAttribute('[data-ptab="armor"]', "aria-pressed") === "true");
  // Postmaster: in the Inventory tab, with the character's materials.
  await p.click('[data-ptab="inventory"]'); await p.waitForTimeout(300);
  l = await lay();
  check("postmaster: in the Inventory tab as its own slot, not a bar", !l.bar && l.pm.length === 1 && /Postmaster\s*5\/21/.test(l.pm[0]) && l.pmTiles === 5 && /postmaster/.test(l.first), JSON.stringify(l));
  check("inventory: the character's materials and consumables are under it", await p.locator("#buckets .inv-group .mat-row").count() > 0);
  check("inventory: the tab passes axe", (await axe(p)).length === 0);
  await p.click("#pm-head button"); await p.waitForTimeout(200);
  check("postmaster: folds like any slot", await p.isHidden("#pm-body") && await p.getAttribute("#pm-head button", "aria-expanded") === "false");
  await p.click("#pm-head button"); await p.waitForTimeout(200);
  // The vault has no postmaster.
  await p.evaluate(() => document.querySelector('#owner-grid [data-owner="vault"]').click()); await p.waitForTimeout(1200);
  check("postmaster: not shown on the vault", (await lay()).pm.length === 0 && (await p.textContent('[data-ptab="inventory"] .pt-n')) === "");
  await p.evaluate(id => document.querySelector('#owner-grid [data-owner="' + id + '"]').click(), TITAN); await p.waitForTimeout(1200);
  const before = p.calls.length;
  await p.click("#buckets .char-pm .pm-all"); await idle(p);
  check("postmaster: Pull all pulls each item to the character", p.calls.slice(before).filter(c => c.ep === "PullFromPostmaster").length === 5, p.calls.slice(before).map(c => c.ep).join(","));
  await p.context_.close();
  // Nearly full (19 of 21): the tab's count turns red; on a tablet the slot goes first, with a warning.
  fill = true;
  const q = await open({ real: true, width: 390, profile: grow });
  check("postmaster: nearly full turns the Inventory count red", await q.evaluate(() => document.querySelector('[data-ptab="inventory"] .pt-n').classList.contains("full")) && /almost full/.test(await q.textContent('[data-ptab="inventory"]')));
  await q.setViewportSize({ width: 700, height: 900 }); await q.waitForTimeout(800);
  const ql = await q.evaluate(() => ({ tabs: !document.getElementById("phone-tabs").hidden, first: (document.querySelector("#buckets > *") || {}).className, h: (document.querySelector("#pm-head") || {}).textContent }));
  check("postmaster: on a tablet (no tabs), nearly full goes first, with a warning", !ql.tabs && /char-pm/.test(ql.first) && /nearly-full/.test(ql.first) && /19\/21, almost full/.test(ql.h), JSON.stringify(ql));
  await q.context_.close();
  // Desktop keeps the bar.
  fill = false;
  const w = await open({ real: true, profile: grow });
  check("postmaster: the wide layout shows a row with each character's in its column, no bottom tabs", await w.evaluate(() => document.querySelectorAll("#buckets .pm-wide .pm-cell").length === 3 && !document.querySelector(".char-pm") && document.getElementById("phone-tabs").hidden));
  check("phone layout: no script errors", !p.errors.length && !q.errors.length && !w.errors.length, [...p.errors, ...q.errors, ...w.errors].join(" | "));
  await w.context_.close();
});

await section("Desktop layout", async () => {
  // DIM desktop: the whole window, the postmaster in each character's
  // column, "Vault beside", packed vault groups and the popup beside the item.
  const p = await open({ real: true, width: 1920 });
  const box = s => p.evaluate(s => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), w: Math.round(r.width) }; }, s);
  check("desktop: the Locker uses the whole window (less the feed tab)", (await box("#locker-root")).w >= 1860, JSON.stringify(await box("#locker-root")));
  const pm = await p.evaluate(() => [...document.querySelectorAll("#buckets .pm-wide .pm-cell")].map(c => ({ o: c.dataset.owner, l: Math.round(c.getBoundingClientRect().left), n: c.querySelectorAll(".pm-tile").length, all: !!c.querySelector("[data-pm-all]") })));
  const cards = await p.evaluate(() => [...document.querySelectorAll("#owner-grid .owner-card")].map(c => ({ o: c.dataset.owner, l: Math.round(c.getBoundingClientRect().left) })));
  check("desktop: each character's postmaster sits under its card, Pull all where there's mail", pm.length === 3 && pm.every(c => Math.abs(c.l - cards.find(x => x.o === c.o).l) <= 2) && pm.filter(c => c.n).every(c => c.all) && pm.some(c => c.n === 5), JSON.stringify({ pm, cards }));
  check("desktop: Vault beside is off at first", await p.getAttribute("#side-toggle", "aria-pressed") === "false" && !(await p.$("#buckets .side-row")));
  await p.click("#side-toggle"); await p.waitForTimeout(300);
  const side = await p.evaluate(() => { const b = document.querySelector("#buckets .bucket:not(.postmaster) .side-row"); if (!b) return null; const a = b.querySelector(".all-chars").getBoundingClientRect(), v = b.querySelector(".vault-all").getBoundingClientRect(); return { a: Math.round(a.right), v: Math.round(v.left), vt: Math.round(v.top), at: Math.round(a.top) }; });
  const cards2 = await p.evaluate(() => [...document.querySelectorAll("#owner-grid .owner-card")].map(c => Math.round(c.getBoundingClientRect().left)));
  const cells = await p.evaluate(() => [...document.querySelector("#buckets .bucket:not(.postmaster) .side-row .all-chars").children].map(c => Math.round(c.getBoundingClientRect().left)));
  check("desktop: Vault beside puts each slot's vault to the right of the characters", !!side && side.v > side.a && Math.abs(side.vt - side.at) < 30, JSON.stringify(side));
  check("desktop: Vault beside keeps the cards over their columns", cells.every((l, k) => Math.abs(l - cards2[k]) <= 2), JSON.stringify({ cells, cards2 }));
  check("desktop: Vault beside is remembered", await p.evaluate(() => localStorage.getItem("rallyflag_locker_side")) === "1");
  const packed = await p.evaluate(() => { const tops = [...document.querySelectorAll("#buckets .vault-all > .vault-class:not(.flat)")].map(g => Math.round(g.getBoundingClientRect().top)); return tops.length - new Set(tops).size; });
  check("desktop: vault type groups share rows", packed > 3, String(packed));
  await p.click("#side-toggle"); await p.waitForTimeout(300);
  // The popup opens beside the item, with Equip on / Move to emblems.
  const id = await p.evaluate(() => document.querySelector('#buckets .vault-all .item-tile[data-id]').dataset.id);
  const tile = await box('#buckets .item-tile[data-id="' + id + '"]');
  await p.click('#buckets .item-tile[data-id="' + id + '"]'); await p.waitForTimeout(400);
  const dlg = await box("#item-dialog");
  check("desktop popup: opens beside the item, not over it", await p.evaluate(() => document.getElementById("item-dialog").classList.contains("pop")) && (dlg.l >= tile.r || dlg.r <= tile.l), JSON.stringify({ dlg, tile }));
  check("desktop popup: Equip on / Move to as emblems, not repeated in the side column", await p.isVisible("#item-dialog .quick-acts .qa-icon") && await p.isHidden("#item-dialog .qa-more") && await p.isHidden("#item-dialog .dlg-actions .act-place") && await p.isVisible("#open-compare"));
  const ax = await axe(p);
  check("desktop popup: axe clean", !ax.length, ax.join(", "));
  p.calls.length = 0;
  await p.click('#item-dialog .quick-acts [data-act="move"][data-to="' + TITAN + '"]'); await idle(p);
  check("desktop popup: Move to moves it and closes the popup", p.calls.some(c => c.ep === "TransferItem") && !(await p.evaluate(() => document.getElementById("item-dialog").open)), p.calls.map(c => c.ep).join(","));
  // Tile size: Large (default) or Small, DIM's size.
  const tw = () => p.$eval("#buckets .bucket:not(.postmaster) .item-tile[data-id]", e => Math.round(e.getBoundingClientRect().width));
  const big = await tw();
  await p.selectOption("#tile-size", "small"); await p.waitForTimeout(200);
  const small = await tw();
  check("tiles: Small makes the tiles DIM's size and is remembered", big === 64 && small === 48 && await p.evaluate(() => localStorage.getItem("rallyflag_locker_tiles")) === "small", big + " → " + small);
  const sax = await axe(p);
  check("tiles: small tiles are axe clean", !sax.length, sax.join(", "));
  await p.selectOption("#tile-size", "large"); await p.waitForTimeout(200);
  // Item feed (DIM's): newest first, tags, Hide tagged, Clear feed.
  await p.keyboard.press("Escape").catch(() => {});
  check("feed: a tab on the right edge, closed at first", await p.isVisible("#feed-tab") && await p.isHidden("#item-feed"));
  await p.click("#feed-tab"); await p.waitForTimeout(200);
  const ids = await p.$$eval("#feed-list .feed-row .item-tile", t => t.map(x => x.dataset.id));
  const cmp = (a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  check("feed: opens with the newest items first (Bungie's ids rise as you pick things up)", ids.length === 40 && ids.every((id, k) => !k || cmp(ids[k - 1], id) > 0), ids.slice(0, 3).join(","));
  const fb = await box("#item-feed"), rb = await box("#locker-root"), nb = await box("nav.site-nav");
  check("feed: the panel doesn't cover the page or the site bar", rb.r <= fb.l && nb.r <= fb.l, JSON.stringify({ fb, rb, nb }));
  const first = ids[0];
  await p.click('#feed-list [data-feed-tag="junk"][data-id="' + first + '"]');
  check("feed: a tag button tags the item", await p.getAttribute('#feed-list [data-feed-tag="junk"][data-id="' + first + '"]', "aria-pressed") === "true" &&
    await p.evaluate(id => document.querySelector('#buckets .item-tile[data-id="' + id + '"]').classList.contains("tag-junk"), first));
  await p.check("#feed-hide-tagged");
  check("feed: Hide tagged hides it", !(await p.$('#feed-list .item-tile[data-id="' + first + '"]')));
  await p.uncheck("#feed-hide-tagged");
  await p.click('#feed-list .item-tile[data-id="' + ids[1] + '"]'); await p.waitForTimeout(300);
  const ft = await box('#feed-list .item-tile[data-id="' + ids[1] + '"]'), fd = await box("#item-dialog");
  check("feed: an item opens its popup beside the feed", fd.r <= ft.l, JSON.stringify({ ft, fd }));
  await p.keyboard.press("Escape"); await p.waitForTimeout(200);
  const fax = await axe(p);
  check("feed: axe clean", !fax.length, fax.join(", "));
  await p.click("#feed-clear");
  check("feed: Clear feed empties it until new gear arrives", /Nothing new since you cleared/.test(await p.textContent("#feed-list")));
  await p.click("#feed-close");
  check("feed: closes back to the tab, focus on it", await p.isHidden("#item-feed") && await p.evaluate(() => document.activeElement.id === "feed-tab"));
  check("desktop: no script errors", !p.errors.length, p.errors.join(" | "));
  await p.context_.close();
  const ph = await open({ real: true, width: 390 });
  check("feed: not on phones", await ph.isHidden("#feed-tab") && await ph.isHidden("#item-feed"));
  check("tiles: the size choice is desktop only", await ph.isHidden("#tile-size"));
  await ph.context_.close();
});

await section("Make room", async () => {
  const p = await open({ real: true });
  const shownIds = async () => [...new Set(await p.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id)))];
  const q = async text => { await p.fill("#locker-search", text); await p.waitForTimeout(350); return shownIds(); };
  const KINETIC = 1498876634;
  const titanKin = DEMO.characterInventories.data[TITAN].items.filter(i => i.bucketHash === KINETIC).map(i => i.itemInstanceId);
  const vaultKin = await q("in:vault slot:kinetic");
  check("make room: the sample Titan's kinetic slot has one space and the vault has kinetic weapons", titanKin.length === INV_CAP - 1 && vaultKin.length >= 3, titanKin.length + " / " + vaultKin.length);
  // Two in: the first fills the slot, the second sends one of the Titan's own to the vault (never one of the two).
  const two = vaultKin.slice(0, 2);
  await q(two.map(id => "id:" + id).join(" or "));
  p.calls.length = 0;
  await p.selectOption("#bulk-move", TITAN); await p.click("#bulk-move-go"); await idle(p);
  const tr = p.calls.filter(c => c.ep === "TransferItem").map(c => c.body);
  const spare = tr.find(b => b.transferToVault && titanKin.includes(b.itemId));
  const lastIn = tr.findIndex(b => !b.transferToVault && b.itemId === two[1]);
  check("make room: a bulk move into a full slot sends a spare to the vault first", /^Moved 2 items/.test(await toastText(p)) && /to the vault to make room/.test(await toastText(p)) &&
    !!spare && tr.indexOf(spare) < lastIn && !tr.some(b => b.transferToVault && two.includes(b.itemId)), await toastText(p) + " " + JSON.stringify(tr));
  check("make room: the slot stays at 9", (await q("in:titan slot:kinetic -is:equipped")).length === INV_CAP);
  // One in from the item popup: the same.
  await q("id:" + vaultKin[2]);
  await p.click('#buckets .item-tile[data-id="' + vaultKin[2] + '"]');
  await p.click('#item-dialog .quick-acts [data-act="move"][data-to="' + TITAN + '"]'); await idle(p);
  const said = await toastText(p);
  await p.keyboard.press("Escape");
  check("make room: Move in the popup makes room too and says what went", /to the vault to make room/.test(said) && (await q("in:titan slot:kinetic -is:equipped")).length === INV_CAP, said + " " + (await q("in:titan slot:kinetic -is:equipped")).length);
  check("make room: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2d2. Copies (clean up a weapon's copies) ----------
await section("Copies", async () => {
  const p = await open({ hash: "#copies" });
  await p.waitForSelector(".cp-pick");
  const counts = await p.$$eval(".cp-pick b", b => b.map(x => parseInt(x.textContent, 10)));
  check("copies: lists the weapons you have more than one of, most copies first", counts.length > 0 && counts.every(n => n >= 2) && counts.every((n, k) => !k || n <= counts[k - 1]), counts.join(","));
  let v = await axe(p); check("copies: the weapon list passes axe", !v.length, v.join(", "));
  const name = await p.$eval(".cp-pick-name", e => e.firstChild.textContent);
  // From the item popup: Clean up N copies opens the tab on that weapon.
  await p.click("#tab-gear");
  await p.click('#buckets .item-tile[aria-label^="' + name + ',"]');
  await p.click("#open-copies"); await p.waitForSelector(".cp-cols .wish-col", { timeout: 30000 });
  check("copies: the popup's Clean up button opens the Copies tab on that weapon", await p.getAttribute("#tab-copies", "aria-selected") === "true" && await p.textContent("#cp-name") === name &&
    await p.evaluate(() => document.activeElement.id === "cp-name") && !await p.locator("#item-dialog").evaluate(d => d.open));
  // A perk on exactly one copy splits them 1 / the rest.
  const one = p.locator('.cp-cols .wish-col:not(:last-child) [data-cp-perk]', { hasText: "On 1 copy" }).first();
  await one.click();
  const total = counts[0];
  check("copies: picking a perk counts the copies with and without it", (await p.textContent("#cp-count")).startsWith("1 of " + total + " copies have this roll.") &&
    await p.locator("#cp-h-false").textContent() === "Have it (1)" && await p.locator("#cp-h-true").textContent() === "Don't have it (" + (total - 1) + ")", await p.textContent("#cp-count"));
  check("copies: the wanted perk is ringed on the copy that has it", await p.locator(".cp-side:first-child .cmp-perk-ico.hit").count() >= 1);
  const eq = p.locator(".cp-side:last-child .cp-copy", { hasText: "equipped" });
  if (await eq.count()) check("copies: an equipped copy stays out of the move", await eq.locator(".cp-check").isDisabled() && !await eq.locator(".cp-check").isChecked());
  v = await axe(p); check("copies: picked perks and the two lists pass axe", !v.length, v.join(", "));
  const junkN = +(await p.textContent("#cp-junk")).match(/\d+/)[0];
  await p.click("#cp-junk");
  check("copies: Tag Junk tags the ticked copies", (await p.textContent("#locker-toast")).startsWith("Tagged " + junkN + " Junk") &&
    await p.evaluate(n => Object.values(JSON.parse(localStorage.getItem("rallyflag_locker_tags") || "{}")).filter(t => t === "junk").length >= n, junkN));
  // Untick one: the counts follow.
  const box = p.locator(".cp-side:last-child .cp-check:not([disabled])").first();
  await box.uncheck();
  check("copies: unticking a copy leaves it out", +(await p.textContent("#cp-junk")).match(/\d+/)[0] === junkN - 1);
  await p.locator(".cp-side:last-child .cp-check:not([disabled])").first().check();
  await p.click("#cp-wish");
  check("copies: Save as wish-list roll adds it to the wish list", /Saved to your wish list/.test(await p.textContent("#locker-toast")) &&
    Object.keys(await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_wishes") || "{}"))).includes(name.toLowerCase()));
  await p.click('[data-cp-roll="clear"]');
  check("copies: Clear empties the picks", await p.locator('.cp-cols .wish-perk[aria-pressed="true"]').count() === 0 && /^Tap the perks/.test(await p.textContent("#cp-count")));
  await p.click("#cp-back");
  check("copies: Other weapons goes back to the list", await p.locator(".cp-pick").count() === counts.length);
  check("copies: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  // Real path: Move sends the ticked copies to the character, one TransferItem each.
  const rp = await open({ real: true, hash: "#copies" });
  await rp.waitForSelector(".cp-pick");
  await rp.locator(".cp-pick").first().click(); await rp.waitForSelector(".cp-cols .wish-col", { timeout: 30000 });
  await rp.locator('.cp-cols .wish-col:not(:last-child) [data-cp-perk]', { hasText: "On 1 copy" }).first().click();
  for (const o of await rp.$$eval("#cp-dest option", x => x.map(e => e.value))){
    await rp.selectOption("#cp-dest", o);
    if (await rp.getAttribute("#cp-move", "aria-disabled") !== "true") break;
  }
  const n = +(await rp.textContent("#cp-move")).match(/\d+/)[0];
  rp.calls.length = 0;
  await rp.click("#cp-move"); await rp.waitForFunction(() => /^Moved/.test(document.getElementById("locker-toast").textContent), null, { timeout: 30000 });
  check("copies (real): Move transfers the ticked copies to the character", n > 0 && rp.calls.filter(c => c.ep === "TransferItem" && c.body.transferToVault === false).length === n, JSON.stringify(rp.calls.map(c => c.ep)));
  check("copies (real): no script errors", !rp.errors.length, rp.errors.join("; "));
  await rp.context_.close();
  // Phone: the perk columns sit two across.
  const P = await open({ width: 390, hash: "#copies" });
  await P.waitForSelector(".cp-pick"); await P.locator(".cp-pick").first().click(); await P.waitForSelector(".cp-cols .wish-col", { timeout: 30000 });
  check("copies (phone): two perk columns across", await P.evaluate(() => { const c = [...document.querySelectorAll(".cp-cols .wish-col")]; return c.length > 1 && Math.round(c[0].getBoundingClientRect().top) === Math.round(c[1].getBoundingClientRect().top) && document.documentElement.scrollWidth <= innerWidth; }));
  await P.context_.close();
});

// ---------- 2e. Your Week (its own page) ----------
await section("Your Week", async () => {
  const p = await open({ url: BASE + "your-week.html?demo", ready: "#yw-app .featured-card" });
  const titles = await p.$$eval(".featured-card .featured-name", n => n.map(x => x.textContent));
  check("week: this week's featured raids and dungeons, three of each", titles.length === 6 && titles.includes("The Desert Perpetual") && titles.includes("Equilibrium"), titles.join(", "));
  const chips = await p.$$eval(".featured-card", cs => cs.map(c => [...c.querySelectorAll(".yw-chars:not(.yw-master) .yw-char")].map(x => x.textContent)));
  check("week: each featured activity shows every character's clear since reset", chips.every(c => c.length === 3) && chips.flat().some(t => /, cleared$/.test(t)) && chips.flat().some(t => /not cleared yet$/.test(t)));
  check("week: chips are a mark and the class initial, muted green ✓ when cleared and red ✕ when not", await p.evaluate(() => [...document.querySelectorAll(".yw-char")].every(c => {
    const mark = c.querySelector(".yw-mark").textContent, shown = c.querySelector(".yw-ci").textContent, bg = getComputedStyle(c).backgroundColor;
    return /^[THW]$/.test(shown) && /^(Titan|Hunter|Warlock)/.test(c.querySelector(".sr-only").textContent) && (c.classList.contains("done") ? bg === "rgb(70, 112, 90)" && mark === "✓" : bg === "rgb(148, 80, 74)" && mark === "✕");
  })));
  // Master clears: a labelled second row for every raid and dungeon with a Master version (14),
  // ticked only by Master clears (the sample has King's Fall: Master on the first two characters).
  const kf = await p.evaluate(() => { const box = [...document.querySelectorAll(".featured-card, .yw-tile")].find(x => /King.s Fall/.test(x.textContent)); return [...box.querySelectorAll(".yw-master .yw-char")].map(c => c.classList.contains("done")); });
  check("week: activities with a Master version get rows labelled N and M, M ticked by Master clears only", await p.locator(".yw-master").count() === 14 && kf.join() === "true,true,false" &&
    await p.evaluate(() => [...document.querySelectorAll(".yw-master")].every(r => r.previousElementSibling.querySelector(".yw-row-label").textContent === "N" && r.querySelector(".yw-row-label").textContent === "M")) &&
    await p.evaluate(() => [...document.querySelectorAll(".featured-card, .yw-tile")].filter(x => /Garden of Salvation|Last Wish/.test(x.textContent)).every(x => !x.querySelector(".yw-master"))), kf.join());
  check("week: every featured card's guide link sits at the same height (a gap where there's no Master row)", await p.evaluate(() => {
    const y = [...document.querySelectorAll(".featured-card")].map(c => Math.round(c.querySelector(".featured-link").getBoundingClientRect().top - c.querySelector(".featured-name").getBoundingClientRect().top));
    return new Set(y).size === 1;
  }));
  const idx = await p.evaluate(() => window.ActivityIndex.raids.length + window.ActivityIndex.dungeons.length);
  check("week: the rest shows every raid and dungeon not featured as art tiles with the same chips", await p.locator(".yw-tile").count() === idx - 6 && await p.locator(".yw-tile .yw-chars:not(.yw-master) .yw-char").count() === (idx - 6) * 3 && await p.locator(".yw-tile .yw-char.done").count() > 0 && await p.locator('a.yw-tile[href*="raid-"]').count() > 0);
  check("week: links to our guide from each featured card", await p.locator('.featured-card a.featured-link[href*="raid-"]').count() === 3 && await p.locator('.featured-card a.featured-link[href*="dungeon-"]').count() === 3);
  check("week: season pass, milestones, pursuits and seals render", await p.locator(".pg-season").count() === 1 && await p.locator(".pg-ms-row").count() >= 3 && await p.locator(".pg-card").count() > 0 && await p.locator(".pg-seal").count() >= 1);
  check("week: pursuits expiring before reset are marked", await p.locator(".pg-tag").count() >= 1);
  const other = await p.getAttribute('[data-yw-owner][aria-pressed="false"]', "data-yw-owner");
  await p.click('[data-yw-owner="' + other + '"]');
  check("week: switching character shows theirs, focus stays", await p.evaluate(c => document.activeElement.dataset.ywOwner === c, other) && await p.locator(".pg-card").count() > 0);
  check("week: the switch links back to This Week", await p.getAttribute('.yw-switch a[aria-current="page"]', "href") === "your-week.html" && await p.locator('.yw-switch a[href="this-week.html"]').count() === 1);
  const v = await axe(p); check("week passes axe", !v.length, v.join(", "));
  check("week: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  const ph = await open({ width: 390, url: BASE + "your-week.html?demo", ready: "#yw-app .yw-tile" });
  check("week: on a phone every row of chips stays on one line", await ph.evaluate(() => [...document.querySelectorAll(".yw-chars")].every(r => { const t = [...r.querySelectorAll(".yw-char")].map(c => c.getBoundingClientRect().top); return Math.max(...t) - Math.min(...t) < 2; })));
  await ph.context_.close();
  // Signed out: an explanation, a sign-in and the sample.
  const so = await open({ signedOut: true, url: BASE + "your-week.html" });
  await so.waitForSelector("#yw-signin");
  check("week: signed out, it explains and offers sign-in and sample data", /Sign in with Bungie\.net to see your week/.test(await so.textContent("#yw-status")) && await so.locator('a[href="your-week.html?demo"]').count() === 1);
  await so.context_.close();
  // Signed in: the profile call with progress components, and each character's raid and dungeon history.
  const q = await open({ real: true, url: BASE + "your-week.html", ready: "#yw-app .featured-card" });
  const ids = DEMO.profile.data.characterIds;
  check("week: signed in, it reads progress and each character's raid and dungeon history", q.calls.some(c => c.ep === "Week profile" && /components=100,104,200,201,202,300,301,700/.test(c.body)) &&
    ids.every(id => q.calls.some(c => c.ep === "Activity history" && c.body.includes(id) && /mode=4/.test(c.body)) && q.calls.some(c => c.ep === "Activity history" && c.body.includes(id) && /mode=82/.test(c.body))));
  check("week: and shows the same clears as the sample", JSON.stringify(await q.$$eval(".featured-card", cs => cs.map(c => [...c.querySelectorAll(".yw-chars:not(.yw-master) .yw-char")].map(x => x.textContent)))) === JSON.stringify(chips));
  check("week: signed in, no script errors", !q.errors.length, q.errors.join("; "));
  await q.context_.close();
  // Season rank past 100 (a player's real numbers: rank 154 in game). The
  // reward track keeps counting while the bonus track counts the same
  // ranks again, so the rank is not their sum.
  const saved = JSON.stringify(WEEK.progress.characterProgressions);
  // Triumphant (Monument of Triumph's current pass): reward and prestige progressions.
  for (const c of Object.values(WEEK.progress.characterProgressions.data)){
    Object.assign(c.progressions[3642754928], { level: 154, levelCap: 100, progressToNextLevel: 452432, nextLevelAt: 500000 });
    Object.assign(c.progressions[276883584], { level: 54, levelCap: -1, progressToNextLevel: 452432, nextLevelAt: 500000 });
  }
  const r = await open({ real: true, url: BASE + "your-week.html", ready: "#yw-app .pg-season" });
  check("week: season rank past 100 is the in-game rank (154), not the two tracks added (208)", (await r.textContent(".pg-rank b")) === "154" && /452,432 \/ 500,000 XP to rank 155/.test(await r.textContent(".pg-season")), await r.textContent(".pg-season"));
  await r.context_.close();
  WEEK.progress.characterProgressions = JSON.parse(saved);
  // The Locker no longer has a Progress tab.
  const l = await open();
  check("locker: Progress lives on Your Week now, not in the Locker", await l.locator("#tab-progress").count() === 0);
  await l.context_.close();
});

// ---------- 2f. New markers, infusion, stat totals, DIM links (sample data) ----------
await section("DIM extras", async () => {
  const p = await open({ hash: "#gear" });
  check("new: a first visit marks nothing new", await p.locator(".tile-new").count() === 0 && await p.isHidden("#new-clear"));
  const ids = await p.$$eval("#buckets .item-tile[data-id]", t => t.map(x => x.dataset.id));
  const fresh = ids.slice(3, 6);
  await p.evaluate(drop => { const s = JSON.parse(localStorage.getItem("rallyflag_locker_seen:demo")); localStorage.setItem("rallyflag_locker_seen:demo", JSON.stringify(s.filter(id => !drop.includes(id)))); }, fresh);
  await p.reload(); await p.waitForSelector("#locker-app:not([hidden])", { timeout: 90000 }); await p.waitForTimeout(600);
  check("new: items not seen before get a dot and say so", await p.locator(".tile-new").count() === 3 && /, new(,|$)/.test(await p.getAttribute('#buckets .item-tile[data-id="' + fresh[0] + '"]', "aria-label")) && /Mark 3 new as seen/.test(await p.textContent("#new-clear")));
  await p.fill("#locker-search", "is:new"); await p.waitForTimeout(300);
  check("new: is:new finds them", await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() === 3);
  await p.fill("#locker-search", ""); await p.waitForTimeout(300);
  await p.click('#buckets .item-tile[data-id="' + fresh[0] + '"]');
  const fuel = await p.$$eval("[data-fuel]", b => b.map(x => x.textContent));
  check("infuse: the popup lists higher-Power fuel of the same category", fuel.length >= 1 && fuel.every(t => /\+\d+/.test(t)), fuel.join(" | "));
  await p.keyboard.press("Escape");
  check("new: opening an item clears its dot", await p.locator(".tile-new").count() === 2);
  await p.click("#new-clear");
  check("new: Mark as seen clears the rest", await p.locator(".tile-new").count() === 0 && await p.isHidden("#new-clear"));
  const armorTiles = await p.locator("#buckets .item-tile[data-id] .tile-total").count();
  check("armor tiles show their stat total", armorTiles > 40 && /stat total \d+/.test(await p.$eval("#buckets .item-tile[data-id]:has(.tile-total)", t => t.getAttribute("aria-label"))));
  // Copy DIM link: DIM's loadout link format, which our own importer reads back.
  await p.context_.grantPermissions(["clipboard-read", "clipboard-write"]);
  await p.click("#tab-loadouts"); await p.fill("#lo-name", "DIM out"); await p.click('[data-lo-save="' + TITAN + '"]');
  const id = (await p.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
  await p.click('[data-lo-dim="' + id + '"]'); await p.waitForTimeout(200);
  const url = await p.evaluate(() => navigator.clipboard.readText());
  const j = JSON.parse(decodeURIComponent(url.split("loadout=")[1]));
  check("dim link: Copy DIM link makes a DIM loadout link with gear, subclass and mods, but no shaders or ornaments", url.startsWith("https://app.destinyitemmanager.com/loadouts?loadout=") && j.name === "DIM out" && j.equipped.length >= 9 && j.parameters.mods.length > 0 && Object.keys(j.parameters.modsByBucket).length === 0 &&
    Object.keys((await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.name === "DIM out"))).cosmetics).length > 0);
  await importAndSave(p, url);
  check("dim link: and it imports back", /DIM out saved/.test(await toastText(p)), await toastText(p));
  // A DIM link is whatever its maker typed: an id built to break out of an attribute, HTML in the name.
  const evil = Object.assign({}, j, { id: 'x" onmouseover="window.__pwn=1" data-x="', name: '<img src=x onerror="window.__pwn=2">Evil', classType: '"><b>' });
  if (evil.equipped[0]) evil.equipped = [Object.assign({}, evil.equipped[0], { id: '1" onclick="window.__pwn=3' })].concat(evil.equipped.slice(1));
  await importAndSave(p, "https://app.destinyitemmanager.com/loadouts?loadout=" + encodeURIComponent(JSON.stringify(evil)));
  await p.waitForTimeout(300);
  const pwn = await p.evaluate(() => ({ pwn: window.__pwn || 0, attrs: document.querySelectorAll("#view-loadouts [onmouseover], #view-loadouts [onclick], #view-loadouts img[onerror]").length,
    ids: JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).map(x => x.id) }));
  check("dim link: a crafted DIM link can't inject markup (ids keep id characters, the name is text)", !pwn.pwn && !pwn.attrs && pwn.ids.every(id => /^[A-Za-z0-9_-]+$/.test(id)) && /<img src=x/.test(await p.textContent("#view-loadouts")), JSON.stringify(pwn));
  // Materials and currencies.
  await p.click("#tab-gear"); await p.click("#materials-btn");
  check("materials: the button lists materials and currencies with totals", await p.evaluate(() => document.getElementById("item-dialog").dataset.view) === "materials" && await p.locator(".mat-row").count() >= 8 && /\d/.test(await p.textContent(".mat-row .mat-qty")));
  const mv = await axe(p); check("materials passes axe", !mv.length, mv.join(", "));
  await p.keyboard.press("Escape");
  // Keyboard shortcuts.
  await p.locator("body").focus(); await p.keyboard.press("l");
  check("keys: l opens Loadouts", await p.isVisible("#view-loadouts"));
  await p.keyboard.press("a");
  check("keys: a opens Armor Sets", await p.isVisible("#view-sets"));
  await p.keyboard.press("/");
  check("keys: / goes to Gear and focuses the search", await p.isVisible("#view-gear") && await p.evaluate(() => document.activeElement.id) === "locker-search");
  await p.keyboard.type("gl");
  check("keys: typing in the search box is just typing", (await p.inputValue("#locker-search")) === "gl" && await p.isVisible("#view-gear"));
  await p.fill("#locker-search", ""); await p.locator("#locker-count").click();
  await p.keyboard.press("m");
  check("keys: m opens Materials", await p.evaluate(() => document.getElementById("item-dialog").dataset.view) === "materials");
  await p.keyboard.press("g");
  check("keys: shortcuts are off while a popup is open", await p.evaluate(() => document.getElementById("item-dialog").open));
  await p.keyboard.press("Escape"); await p.keyboard.press("Shift+?");
  check("keys: ? lists the shortcuts", await p.evaluate(() => document.getElementById("item-dialog").dataset.view) === "keys" && await p.locator(".mat-row kbd.key").count() >= 7);
  const kv = await axe(p); check("shortcut list passes axe", !kv.length, kv.join(", "));
  await p.keyboard.press("Escape");
  check("extras: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2g1. Clarity perk descriptions (their rules: HANDOFF item 65) ----------
await section("Clarity", async () => {
  const p = await open({ hash: "#gear" });
  await p.click('#buckets .item-tile[data-id]:has(.tile-dmg), #buckets .item-tile[data-id]');
  const perk = p.locator("#item-dialog [data-plug]:not(.mod-sq)").nth(2), hash = await perk.getAttribute("data-plug");
  CLARITY_FIX.perks = { [hash]: { hash: +hash, name: "Test", descriptions: { en: [
    { linesContent: [{ text: "Deals 25% more damage to " }, { classNames: ["solar"] }, { text: "Scorched targets. " }, { text: "Buff rules", link: "https://url.d2clarity.com/DamageBuffs" }] },
    { classNames: ["spacer"] }, { linesContent: [{ text: "Stacks 3 times.", classNames: ["bold"] }] }] } } };
  await perk.click(); await p.waitForSelector("#plug-info .clarity", { timeout: 15000 });
  const box = "#plug-info .clarity";
  check("dev: the site menu has the Locker under Loadouts", await p.locator('#site-nav a[href="locker.html"]').count() === 1);
  check("clarity: tapping a perk shows Clarity's description as written", /Deals 25% more damage to Scorched targets\. Buff rules/.test(await p.textContent(box)) && await p.locator(box + " b").textContent() === "Stacks 3 times." && await p.locator(box + ' .cl-ico[role="img"][aria-label="Solar"]').count() === 1);
  check("clarity: credited and linked next to the text, marked as not ours, with their Discord for feedback",
    await p.locator(box + ' a[href="https://d2clarity.com"]').count() === 1 && /Community Insights/.test(await p.textContent(box)) && /not Rally Flag/.test(await p.textContent(box)) && await p.locator(box + ' a[href="https://d2clarity.com/discord"]').count() === 1);
  check("clarity: downloads their version file and descriptions once", p.clarityCalls.join() === "versions.json,descriptions/dim.json", p.clarityCalls.join());
  const v = await axe(p); check("clarity passes axe", !v.length, v.join(", "));
  // The wish-list picker and Compare: tapping a perk opens a details panel with it.
  await p.click("#open-compare");
  await p.click('[data-cmp-perk="' + hash + '"]'); await p.waitForSelector(".perk-panel .clarity");
  check("clarity: in Compare, tapping a perk shows its details with Clarity's text and credit", /Deals 25% more damage/.test(await p.textContent(".perk-panel")) && await p.locator('.perk-panel a[href="https://d2clarity.com"]').count() === 1);
  const cv = await axe(p); check("compare perk panel passes axe", !cv.length, cv.join(", "));
  await p.click(".perk-panel-x");
  check("clarity: the panel closes", !await p.locator(".perk-panel").count());
  await p.keyboard.press("Escape");
  await p.click('#buckets .item-tile[data-id]'); await p.click("#wish-add"); await p.waitForSelector('[data-wish-h="' + hash + '"]');
  await p.click('[data-wish-h="' + hash + '"]'); await p.waitForSelector(".perk-panel .clarity");
  check("clarity: in the wish-list picker, tapping a perk picks it and shows its details", await p.getAttribute('[data-wish-h="' + hash + '"]', "aria-pressed") === "true" && /Deals 25% more damage/.test(await p.textContent(".perk-panel")));
  const wv = await axe(p); check("wish perk panel passes axe", !wv.length, wv.join(", "));
  await p.keyboard.press("Escape");
  // Same version next visit: only the version check; a new version: fresh descriptions.
  await p.reload(); await p.waitForSelector("#locker-app:not([hidden])", { timeout: 90000 }); await p.waitForTimeout(600);
  p.clarityCalls.length = 0;
  await p.click('#buckets .item-tile[data-id]'); await p.locator("#item-dialog [data-plug]:not(.mod-sq)").nth(2).click(); await p.waitForSelector("#plug-info .clarity");
  check("clarity: next visit checks the version and reuses the saved copy", p.clarityCalls.join() === "versions.json", p.clarityCalls.join());
  await p.keyboard.press("Escape");
  CLARITY_FIX.version = 2; CLARITY_FIX.perks[hash].descriptions.en[0].linesContent[0].text = "Now deals 30% more damage to ";
  await p.reload(); await p.waitForSelector("#locker-app:not([hidden])", { timeout: 90000 }); await p.waitForTimeout(600);
  p.clarityCalls.length = 0;
  await p.click('#buckets .item-tile[data-id]'); await p.locator("#item-dialog [data-plug]:not(.mod-sq)").nth(2).click(); await p.waitForSelector("#plug-info .clarity");
  check("clarity: a new version on their side is downloaded and shown", p.clarityCalls.join() === "versions.json,descriptions/dim.json" && /Now deals 30%/.test(await p.textContent("#plug-info .clarity")), p.clarityCalls.join());
  await p.keyboard.press("Escape");
  // Credits in Tools, and the off switch.
  if (await p.isHidden("#tools-panel")) await p.click("#tools-btn");
  check("clarity: the Tools row credits Clarity with their site, Discord and Ko-fi", await p.locator('#clarity-row a[href="https://d2clarity.com"]').count() === 1 && await p.locator('#clarity-row a[href="https://d2clarity.com/discord"]').count() === 1 && await p.locator('#clarity-row a[href="https://url.d2clarity.com/ko-fi"]').count() === 1);
  check("clarity: the setting is a switch, announced as on", await p.getAttribute("#clarity-on", "role") === "switch" && await p.getAttribute("#clarity-on", "aria-checked") === "true" && /Perk insights/.test(await p.textContent("#clarity-on")));
  await p.click("#clarity-on");
  check("clarity: tapping the switch turns it off (and keeps focus on it)", await p.getAttribute("#clarity-on", "aria-checked") === "false" && await p.evaluate(() => document.activeElement.id) === "clarity-on");
  await p.click('#buckets .item-tile[data-id]'); await p.locator("#item-dialog [data-plug]:not(.mod-sq)").nth(2).click(); await p.waitForTimeout(500);
  check("clarity: turning it off hides the descriptions and is remembered", !await p.locator("#plug-info .clarity").count() && await p.evaluate(() => localStorage.getItem("rallyflag_locker_clarity")) === "off");
  await p.keyboard.press("Escape"); await p.click("#clarity-on");
  check("clarity: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  // rallyflag.gg: on since the Locker launched (CLARITY_ON_PROD), and the menu links it.
  const q = await open({ url: "https://rallyflag.gg/locker.html?demo" });
  await q.click('#buckets .item-tile[data-id]'); await q.locator("#item-dialog [data-plug]:not(.mod-sq)").nth(2).click(); await q.waitForTimeout(800);
  check("clarity: on at rallyflag.gg too", q.clarityCalls.length > 0, q.clarityCalls.join());
  check("rallyflag.gg: the site menu links the Locker", await q.locator('#site-nav a[href="locker.html"]').count() === 1);
  check("clarity: rallyflag.gg Locker has no script errors", !q.errors.length, q.errors.join("; "));
  await q.context_.close();
});

// ---------- 2g0. Master raid surges (Home, This Week) ----------
await section("Master surges", async () => {
  // Every Master raid listed with Void and Strand Surge (real hashes), so
  // whichever raids rotate in this week, the ones with a Master version show them.
  const MASTERS = [3257594522, 2964135793, 1507509200, 3889634515, 4217492330, 3022541210, 1681562271, 2918919505, 4129614942];
  const ms = { 1: { milestoneHash: 1, activities: MASTERS.map(h => ({ activityHash: h, modifierHashes: [12, 3196075844, 3810297122] })) } };
  const tw = await open({ url: BASE + "this-week.html", ready: "#featured-raids-content .featured-card", milestones: ms });
  const want = await tw.evaluate(() => { const F = window.FeaturedRotationData; return F.featuredForWeek(F.currentWeekIndex()).raids.filter(window.RallyFlagSurges.hasMaster); });
  await tw.waitForFunction(() => [...document.querySelectorAll("[data-surges]")].every(x => x.getAttribute("aria-busy") === "false"));
  const rows = await tw.$$eval("#featured-raids-content [data-surges]", r => r.map(x => [x.dataset.surges, x.textContent]));
  check("surges: This Week's featured raids with a Master version show its surges as corner badges, the rest none", rows.length === want.length && rows.every(([slug, t]) => want.includes(slug) && /Master surges: Void surge\s*Strand surge/.test(t)) &&
    await tw.$$eval("#featured-raids-content .card-surges", r => r.every(x => x.title === "Master surges: Void, Strand" && x.querySelectorAll("img").length === 2)), JSON.stringify(rows) + " want " + want);
  check("surges: next week's cards have no surge row (Bungie only lists this week)", await tw.locator("#next-week-raids-content [data-surges]").count() === 0);
  const v = await axe(tw); check("surges: This Week passes axe", !v.length, v.join(", "));
  // Every raid card, as if each had a Master version this week: the row reads right and passes axe.
  await tw.evaluate(() => document.querySelectorAll("#featured-raids-content .featured-card").forEach(c => c.querySelector(".featured-name").insertAdjacentHTML("afterend", '<div class="surge-row t-row" data-surges="kings-fall" aria-busy="true"></div>')));
  await tw.evaluate(() => window.RallyFlagSurges.fill()); await tw.waitForTimeout(300);
  check("surges: a surge row with names renders as element pills", await tw.locator('#featured-raids-content .t-row .surge-chip.surge-void:not(.icon-only)').count() === await tw.locator("#featured-raids-content .featured-card").count());
  await tw.context_.close();
  const home = await open({ url: BASE + "index.html", ready: "#feature .feature-tile", milestones: ms });
  await home.evaluate(() => { document.querySelector(".feature-tile-name").insertAdjacentHTML("afterend", '<span class="surge-row tile-surges" data-surges="vault-of-glass" data-icons-only aria-busy="true"></span>'); window.RallyFlagSurges.fill(); });
  await home.waitForSelector('.tile-surges .surge-chip');
  check("surges: Home tiles show the icons, named for screen readers", /Master surges: Void surge\s*Strand surge/.test(await home.textContent('.tile-surges')) && await home.locator(".tile-surges").first().locator("img").count() === 2 && await home.locator(".tile-surges").first().getAttribute("title") === "Master surges: Void, Strand");
  await home.evaluate(() => { document.getElementById("rh-meta").insertAdjacentHTML("beforeend", '<span class="surge-row rh-surges" data-surges="vault-of-glass" data-icons-only aria-busy="true"></span>'); window.RallyFlagSurges.fill(); });
  await home.waitForSelector('.rh-surges .surge-chip');
  check("surges: Home's hero shows them as icons too, no label", await home.locator(".rh-surges").first().locator(".surge-chip.icon-only img").count() === 2 && await home.$eval(".rh-surges", e => { const c = e.cloneNode(true); c.querySelectorAll(".sr-only").forEach(x => x.remove()); return c.textContent.trim(); }) === "");
  await home.context_.close();
  const slot = p => p.evaluate(() => { document.querySelector("#featured-raids-content .featured-name").insertAdjacentHTML("afterend", '<div class="surge-row" id="t-surge" data-surges="kings-fall" aria-busy="true"></div>'); window.RallyFlagSurges.fill(); });
  const none = await open({ url: BASE + "this-week.html", ready: "#featured-raids-content .featured-card", milestones: {} });
  await slot(none); await none.waitForSelector('#t-surge[aria-busy="false"]');
  check("surges: a week Bungie doesn't list says so", /Not listed by Bungie this week/.test(await none.textContent("#t-surge")));
  await none.context_.close();
  const down = await open({ url: BASE + "this-week.html", ready: "#featured-raids-content .featured-card", milestones: "down" });
  await slot(down); await down.waitForSelector('#t-surge[aria-busy="false"]');
  check("surges: when Bungie is down it says so instead of hanging", /Couldn't load from Bungie/.test(await down.textContent("#t-surge")));
  await down.context_.close();
});

// ---------- 2g1a. Item popup layout ----------
await section("Item popup layout", async () => {
  const p = await open({ hash: "#gear" });
  await p.click("#buckets .item-tile[data-id]");
  await p.waitForFunction(() => !document.getAnimations().some(a => a.playState === "running" && a.animationName === "rf-pop")); // the popup's entrance (it scales in)
  const box = sel => p.$eval(sel, e => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const body = await box("#item-dialog .dlg-body"), side = await box("#item-dialog .dlg-side"), info = await box("#plug-info");
  check("popup: on desktop the item is on the left, the actions and details panel on the right", side.x >= body.x + body.w - 2 && await p.isVisible('#item-dialog .quick-acts [data-act="equip"]') && await p.isHidden("#act-toggle"));
  const perks = p.locator("#item-dialog [data-plug]:not(.mod-sq)");
  await perks.nth(0).click(); const h1 = (await box("#plug-info")).h;
  await perks.nth((await perks.count()) - 1).click(); await p.waitForTimeout(300); const h2 = (await box("#plug-info")).h;
  check("popup: the details panel keeps its height whatever it shows", Math.abs(h1 - info.h) < 1 && Math.abs(h2 - info.h) < 1, [info.h, h1, h2].join(" / "));
  const v = await axe(p); check("popup layout passes axe (desktop)", !v.length, v.join(", "));
  await p.context_.close();
  const q = await open({ width: 390, hash: "#gear" });
  check("phone: the Locker page can't pan sideways", await q.evaluate(() => { scrollTo(200, scrollY); return scrollX === 0 && getComputedStyle(document.body).overflowX === "clip"; }));
  await q.click("#buckets .item-tile[data-id]");
  check("popup: on a phone the actions are folded behind a button, perks come first", await q.isVisible("#act-toggle") && await q.isHidden('#item-dialog [data-act="equip"]'));
  await q.click("#act-toggle");
  check("popup: the button shows the other actions, without repeating Equip and Move from the bar", await q.isVisible("#open-compare") && await q.isHidden("#dlg-actions .act-place") && await q.getAttribute("#act-toggle", "aria-expanded") === "true");
  const w = await axe(q); check("popup layout passes axe (phone)", !w.length, w.join(", "));
  // An armor piece with a mod tapped: the whole sheet scrolls as one, no small inner scroll boxes.
  await q.keyboard.press("Escape"); await q.waitForTimeout(300);
  await q.click('[data-ptab="armor"]'); // phones show armor in its own tab
  await q.click("#buckets .item-tile[data-id]:has(.tile-total)"); await q.click("#item-dialog .mod-sq:not(.empty)"); await q.waitForTimeout(600);
  const scrollers = await q.evaluate(() => [document.getElementById("item-dialog"), ...document.querySelectorAll("#item-dialog *")].filter(e => e.scrollHeight > e.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(e).overflowY)).map(e => e.id || e.className));
  check("popup: on a phone the popup itself is the only thing that scrolls (no box inside it)", scrollers.length === 1 && scrollers[0] === "item-dialog", scrollers.join(", "));
  const feel = await q.evaluate(() => { const d = document.getElementById("item-dialog"), c = getComputedStyle(d), h = d.querySelector(".dlg-head").getBoundingClientRect();
    d.scrollTop = 300; const h2 = d.querySelector(".dlg-head").getBoundingClientRect(); d.scrollTop = 0;
    return { x: c.overflowX, touch: c.touchAction, lock: document.documentElement.classList.contains("dlg-lock") && getComputedStyle(document.body).overflowY === "hidden", pinned: Math.abs(h2.top - h.top) < 1 }; });
  check("popup: on a phone it swipes up and down only, the header stays put, and the page behind is locked", feel.x === "hidden" && feel.touch === "pan-y" && feel.lock && feel.pinned, JSON.stringify(feel));
  // The pinned header is opaque: what scrolls under it doesn't show through.
  const headBg = await q.evaluate(() => { const d = document.getElementById("item-dialog"); d.scrollTop = 400; const h = d.querySelector(".dlg-head"), r = h.getBoundingClientRect(), c = getComputedStyle(h);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + 8); d.scrollTop = 0; return { color: c.backgroundColor, inHead: !!(top && top.closest(".dlg-head")) }; });
  check("popup: the pinned header is solid, so the item scrolls under it", /^(rgb\([^,]+,[^,]+,[^,]+\)|color\(srgb [\d.e-]+ [\d.e-]+ [\d.e-]+\))$/.test(headBg.color) && headBg.inHead, JSON.stringify(headBg));
  await q.keyboard.press("Escape"); await q.waitForTimeout(200);
  check("popup: closing it unlocks the page", !(await q.evaluate(() => document.getElementById("item-dialog").open)) && !(await q.evaluate(() => document.documentElement.classList.contains("dlg-lock"))));
  // Swipe down to close (phones): drag the header. Real touch events through CDP.
  const cdp = await q.context_.newCDPSession(q);
  const dragHead = async (dy, ms) => {
    const r = await q.evaluate(() => { const h = document.querySelector("#item-dialog .dlg-head").getBoundingClientRect(); return { x: h.left + 60, y: h.top + 12 }; });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: r.x, y: r.y }] });
    const steps = Math.max(4, Math.round(ms / 15));
    for (let i = 1; i <= steps; i++){ await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: r.x, y: r.y + dy * i / steps }] }); await q.waitForTimeout(ms / steps); }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); await q.waitForTimeout(450);
    return q.evaluate(() => document.getElementById("item-dialog").open);
  };
  await q.click("#buckets .item-tile[data-id]"); await q.waitForTimeout(400);
  const handle = await q.evaluate(() => getComputedStyle(document.querySelector("#item-dialog .dlg-head"), "::after").width);
  const afterSlow = await dragHead(80, 600), at = await q.evaluate(() => document.getElementById("item-dialog").style.translate);
  check("popup: on a phone it has a grab handle, and a short slow drag springs back", handle === "36px" && afterSlow && !at, handle + " " + afterSlow + " " + at);
  check("popup: a quick flick down closes it and unlocks the page", !(await dragHead(120, 60)) && !(await q.evaluate(() => document.documentElement.classList.contains("dlg-lock"))));
  await q.click("#buckets .item-tile[data-id]"); await q.waitForTimeout(400);
  check("popup: a slow drag past half its height closes it", !(await dragHead(420, 1500)));
  check("popup layout: no script errors", !p.errors.length && !q.errors.length, p.errors.concat(q.errors).join("; "));
  await q.context_.close();
});

// ---------- 2g1b. One Exotic at a time: the worn one comes off first ----------
await section("Exotic swap", async () => {
  const p = await open({ real: true, hash: "#gear" });
  const find = async q => { await p.fill("#locker-search", q); await p.waitForTimeout(400); return p.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id)); };
  const info = id => allItems.find(i => i.itemInstanceId === id) || {};
  let worn = null, next = null;
  for (const kind of ["armor", "weapon"]){
    const on = (await find("is:exotic is:equipped is:" + kind + " in:titan"))[0];
    if (!on) continue;
    const cands = (await find("is:exotic -is:equipped is:" + kind + (kind === "armor" ? " class:titan" : ""))).filter(id => info(id).bucketHash !== info(on).bucketHash);
    if (cands.length){ worn = on; next = cands[0]; break; }
  }
  await p.fill("#locker-search", ""); await p.waitForTimeout(300);
  if (!worn) check("exotic swap: sample data has a worn exotic and another to try", false);
  else {
    p.calls.length = 0;
    await p.click('#buckets .item-tile[data-id="' + next + '"]');
    await p.click('#item-dialog .quick-acts [data-act="equip"][data-to="' + TITAN + '"]'); await idle(p);
    const equips = p.calls.filter(c => c.ep === "EquipItem").map(c => c.body.itemId);
    const first = equips[0] && info(equips[0]);
    check("exotic swap: equipping a second Exotic first swaps the worn one for a Legendary in its slot, then equips the new one",
      equips.length >= 2 && first.bucketHash === info(worn).bucketHash && equips[0] !== worn && equips[equips.length - 1] === next && /Equipped/.test(await toastText(p)), JSON.stringify(p.calls.map(c => c.ep + ":" + (c.body.itemId || ""))));
  }
  check("exotic swap: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2g2. Touch: long-press to move, swipe to switch character ----------
await section("Touch", async () => {
  const p = await open({ width: 390, touch: true, hash: "#gear" });
  check("touch: tiles aren't draggable on a touch screen", await p.getAttribute("#buckets .item-tile[data-id]", "draggable") !== "true");
  const before = await p.textContent("#locker-count");
  check("phone: the count is this character's items", /^Showing (\d+) of \1 items$/.test(before), before);
  const tile = p.locator("#buckets .slot-equipped .item-tile[data-id]").first(), id = await tile.getAttribute("data-id");
  const box = await tile.boundingBox(), xy = [box.x + 20, box.y + 20];
  await p.evaluate(([x, y]) => document.elementFromPoint(x, y).dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true, clientX: x, clientY: y })), xy);
  await p.waitForTimeout(650);
  await p.evaluate(([x, y]) => { const t = document.elementFromPoint(x, y); t.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", bubbles: true, clientX: x, clientY: y })); t.closest(".item-tile").click(); }, xy);
  check("touch: long-press shows a Move to bar at the bottom, not the popup", await p.isVisible("#drop-bar.quick") && !await p.evaluate(() => document.getElementById("item-dialog").open) && await p.evaluate(() => { const r = document.getElementById("drop-bar").getBoundingClientRect(); return r.bottom > innerHeight - 40 && r.width > 300 && !!document.activeElement.dataset.quick; }));
  await p.click('#drop-bar [data-quick="vault"]'); await idle(p);
  check("touch: a button in the bar moves the item", /Moved .* to the vault/.test(await toastText(p)) && await p.isHidden("#drop-bar") && !await p.locator('#buckets .item-tile[data-id="' + id + '"]').count(), await toastText(p));
  const owner = () => p.getAttribute('.owner-card[aria-pressed="true"]', "data-owner");
  const was = await owner();
  await p.evaluate(() => {
    const el = document.getElementById("buckets"), mk = (x, y) => new Touch({ identifier: 1, target: el, clientX: x, clientY: y });
    el.dispatchEvent(new TouchEvent("touchstart", { touches: [mk(300, 400)], changedTouches: [mk(300, 400)], bubbles: true }));
    el.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [mk(150, 410)], bubbles: true }));
  });
  await p.waitForTimeout(300);
  check("touch: swiping left shows the next character", (await owner()) !== was && /Showing your/.test(await toastText(p)));
  check("touch: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2h. Community wish lists (Voltron, routed to a small list) ----------
await section("Community rolls", async () => {
  const reuse = DEMO.itemComponents.reusablePlugs.data;
  const w = DEMO.characterInventories.data[TITAN].items.find(i => reuse[i.itemInstanceId] && [1498876634, 2465295065, 953998645].includes(i.bucketHash));
  const plugs = DEMO.itemComponents.sockets.data[w.itemInstanceId].sockets.map(x => x.plugHash).filter(Boolean);
  const alt = Object.values(reuse[w.itemInstanceId].plugs)[0].map(x => x.plugItemHash).find(h => !plugs.includes(h));
  const list = "title:Test list\n\n//notes:Great for testing\ndimwishlist:item=" + w.itemHash + "&perks=" + plugs.slice(1, 3).concat(alt ? [alt] : []).join(",") + "\n" +
    "dimwishlist:item=" + w.itemHash + "&perks=1,2,3#notes:never\ndimwishlist:item=-" + w.itemHash + "&perks=" + plugs[1] + "\n";
  let fetched = 0;
  const p = await open();
  await p.context_.route("https://raw.githubusercontent.com/**", r => { fetched++; r.fulfill({ status: 200, contentType: "text/plain", headers: { "access-control-allow-origin": "*" }, body: list }); });
  const tile = '#buckets .item-tile[data-id="' + w.itemInstanceId + '"]';
  check("community: off by default, nothing downloaded", fetched === 0 && await p.locator(tile + " .community").count() === 0);
  await p.click("#tools-btn"); await p.click("#community-on");
  await p.waitForFunction(() => /rolls for your weapons/.test(document.getElementById("community-row").textContent), null, { timeout: 30000 });
  check("community: switching it on downloads the list once and counts your rolls", fetched === 1 && /2 rolls for your weapons/.test(await p.textContent("#community-row")), await p.textContent("#community-row"));
  const star = await p.locator(tile + " .tile-badge:not(.community)").filter({ hasText: "★" }).count();
  check("community: a copy with the roll (perks it has or can switch to) is marked", /community recommended roll/.test(await p.getAttribute(tile, "aria-label")) && (star || await p.locator(tile + " .tile-badge.community").count() === 1));
  await p.fill("#locker-search", "is:community"); await p.waitForTimeout(300);
  check("community: is:community finds it", await p.locator("#buckets .item-tile[data-id]:not([hidden])").count() >= 1);
  await p.fill("#locker-search", ""); await p.waitForTimeout(200);
  await p.click(tile);
  check("community: the popup says so, with the list's note", /Community roll/.test(await p.textContent("#item-dialog")) && /Great for testing/.test(await p.textContent("#item-dialog")));
  await p.keyboard.press("Escape");
  await p.reload(); await p.waitForSelector("#locker-app:not([hidden])", { timeout: 90000 }); await p.waitForTimeout(800);
  check("community: kept for the week, no new download on reload", fetched === 1 && /community recommended roll/.test(await p.getAttribute(tile, "aria-label")));
  if (await p.isHidden("#community-on")) await p.click("#tools-btn");
  await p.click("#community-on");
  check("community: switching it off removes the marks", !/community recommended roll/.test(await p.getAttribute(tile, "aria-label")));
  check("community: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 2g. Account switcher ----------
await section("Accounts", async () => {
  const one = await open({ real: true });
  check("accounts: one account, no switcher", await one.isHidden("#account-row"));
  await one.context_.close();
  const OTHER = "4611686018400000999";
  const p = await open({ real: true, accounts: [{ membershipType: 2, membershipId: OTHER, displayName: "Couch" }, { membershipType: 1, membershipId: "4611686018400000888", crossSaveOverride: 3, displayName: "Folded" }] });
  const opts = await p.$$eval("#account-pick option", o => o.map(x => x.textContent));
  check("accounts: more than one account offers a switcher (cross-saved ones left out)", opts.length === 2 && /Main · Steam/.test(opts[0]) && /Couch · PlayStation/.test(opts[1]), opts.join(" / "));
  p.calls.length = 0;
  await Promise.all([p.waitForNavigation(), p.selectOption("#account-pick", OTHER)]);
  await p.waitForSelector("#locker-app:not([hidden])", { timeout: 90000 }); await p.waitForTimeout(500);
  check("accounts: switching loads that account's profile, and it's remembered", p.calls.some(c => c.ep === "Profile" && c.body.includes("/Profile/" + OTHER + "/")) && await p.inputValue("#account-pick") === OTHER);
  check("accounts: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 3. Loadouts and max Power (sample data) ----------
await section("Loadouts", async () => {
  const p = await open({ hash: "#loadouts" });
  check("loadouts: #loadouts opens the tab", await p.isVisible("#view-loadouts"));
  await p.fill("#lo-name", "Check Titan"); await p.click('[data-lo-save="' + TITAN + '"]');
  const saved = await status(p);
  check("loadouts: a saved loadout is fully on", /equipped 8 of 8 · subclass set · artifact set · mods (\d+) of \1/.test(saved) && await p.locator('.lo-tile[aria-expanded="true"] .lo-check').count() === 1, saved);
  const b = ".lo-detail:not([hidden]) .lo-build";
  check("loadouts: the card shows the subclass, its choices, artifact perks and mods as icons, with names grouped below",
    await p.locator(b + " .lo-build-row").count() === 3 && await p.locator(b + " .lo-build-row").first().locator(".lo-mini").count() >= 10 &&
    (await p.$$eval(b + " dt", d => d.map(x => x.textContent))).join() === "Super,Abilities,Aspects,Fragments,Artifact perks,Armor mods");
  const bv = await axe(p); check("loadouts: the build view passes axe", !bv.length, bv.join(", "));
  await p.click('[data-lo-pick="g-' + TITAN + '-1"]'); await p.click('[data-game-lo="1"][data-to="' + TITAN + '"]'); await idle(p);
  await p.click('[data-lo-pick^="r-"]');
  check("loadouts: equipping something else is reflected", /equipped 0 of 8/.test(await status(p)), await status(p));
  const id = (await p.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
  await p.click('[data-lo-equip="' + id + '"][data-to="' + TITAN + '"]'); await idle(p);
  check("loadouts: equipping the saved loadout puts it all back", /equipped 8 of 8 · subclass set/.test(await status(p)), await status(p));
  await p.click('[data-lo-max="' + TITAN + '"]'); await idle(p);
  check("max Power: Titan reaches max", /At max Power/.test(await p.textContent('[data-lo-max="' + TITAN + '"]')), await toastText(p));
  // Rename: Enter saves (and the grid follows), Escape cancels, empty is refused.
  await p.click('[data-lo-rename="' + id + '"]');
  check("rename: the name box opens with the name selected", await p.evaluate(() => { const i = document.getElementById("lo-rename-input"); return document.activeElement === i && i.value === "Check Titan" && i.selectionEnd - i.selectionStart === i.value.length; }));
  await p.fill("#lo-rename-input", "Raid DPS"); await p.keyboard.press("Enter");
  const renamed = await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id), id);
  check("rename: Enter saves the new name", renamed.name === "Raid DPS" && /Raid DPS/.test(await p.textContent('[data-lo-pick="r-' + id + '"]')) && !(await p.locator("#lo-rename-input").count()), JSON.stringify(renamed && renamed.name));
  check("rename: focus returns to Rename", await p.evaluate(id => document.activeElement.dataset.loRename === id, id));
  await p.click('[data-lo-rename="' + id + '"]'); await p.fill("#lo-rename-input", "Nope"); await p.keyboard.press("Escape");
  await p.click('[data-lo-rename="' + id + '"]'); await p.fill("#lo-rename-input", "  "); await p.keyboard.press("Enter");
  const still = await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id).name, id);
  check("rename: Escape cancels and an empty name is refused", still === "Raid DPS" && /name first/.test(await toastText(p)), still);
  await p.click("[data-lo-rename-cancel]");
  // Edit: swap a slot, clear one, take mods, add a mod; Save keeps it, Cancel doesn't.
  await p.click('[data-lo-edit="' + id + '"]');
  check("edit: the editor opens on its heading with 8 slots", await p.evaluate(() => document.activeElement.id === "lo-edit-h") && await p.locator(".ed-slot").count() === 8);
  await p.click('[data-ed-slot="1498876634"]');
  check("edit: Change opens a filterable list, focus in the filter", await p.evaluate(() => document.activeElement.id === "ed-q") && await p.locator("[data-ed-pick]").count() > 1);
  await p.fill("#ed-q", "zzzzzz"); check("edit: the filter narrows the list", await p.locator("[data-ed-pick]").count() === 0); await p.fill("#ed-q", "");
  const swap = await p.locator("[data-ed-pick]:not(.on)").first().getAttribute("data-ed-pick");
  await p.click('[data-ed-pick="' + swap + '"]');
  await p.click('[data-ed-clear="3448274439"]');
  await p.click('[data-ed-drop="mods"]');
  await p.selectOption("#ed-mod-add", { index: 2 }); await p.click("#ed-mod-go");
  let v = await axe(p); check("edit: the editor passes axe", !v.length, v.join(", "));
  await p.click("#ed-save");
  const edited = await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id), id);
  check("edit: Save keeps the swap, the cleared slot and the mods", edited.items.length === 7 && edited.items.some(x => x.id === swap) && edited.mods.length === 1 && await p.evaluate(id => document.activeElement.dataset.loEdit === id, id), JSON.stringify(edited.items.length));
  await p.click('[data-lo-edit="' + id + '"]'); await p.click('[data-ed-clear="1498876634"]'); await p.keyboard.press("Escape");
  check("edit: Escape cancels without saving", (await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id), id)).items.length === 7 && !(await p.locator(".lo-edit").count()));
  // Weapons only: saved from the form or made in the editor, any class can equip it.
  await p.fill("#lo-name", "Any weapons"); await p.check("#lo-weapons"); await p.click('[data-lo-save="' + TITAN + '"]');
  const wo = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.name === "Any weapons"));
  check("weapons only: keeps the 3 weapons, any class, no subclass or mods", wo.items.length === 3 && wo.cls === 3 && !wo.subclass && !wo.mods.length && !(await p.isChecked("#lo-weapons")), JSON.stringify([wo.items.length, wo.cls]));
  check("weapons only: every character gets an Equip button", await p.locator('[data-lo-equip="' + wo.id + '"]').count() === await p.locator("[data-lo-save]").count() && /Any class/.test(await p.textContent(".lo-detail:not([hidden]) .lo-main")));
  await p.fill("#lo-name", "Full kit"); await p.click('[data-lo-save="' + TITAN + '"]');
  const kit = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.name === "Full kit").id);
  await p.click('[data-lo-edit="' + kit + '"]'); await p.click("#ed-weapons"); await p.click("#ed-save");
  const wo2 = await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id), kit);
  check("weapons only: the editor's button turns a loadout into one", wo2.cls === 3 && wo2.items.length === 3 && !wo2.mods.length && !wo2.subclass, JSON.stringify([wo2.items.length, wo2.cls]));
  for (const x of [wo.id, kit]){ await p.click('[data-lo-pick="r-' + x + '"]'); await p.click('[data-lo-del="' + x + '"]'); }
  await p.click('[data-lo-pick="r-' + id + '"]');
  // Editor: with an exotic of a kind in the loadout, other slots of that kind offer no exotic.
  await p.click("#tab-gear"); await p.fill("#locker-search", "is:exotic"); await p.waitForTimeout(400);
  const exoIds = new Set(await p.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id)));
  await p.fill("#locker-search", ""); await p.click("#tab-loadouts");
  const WEAPON_B = [1498876634, 2465295065, 953998645], ARMOR_B = [3448274439, 3551918588, 14239492, 20886954, 1585787867];
  const loNow = await p.evaluate(id => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === id), id);
  const bucketOf = x => (allItems.find(i => i.itemInstanceId === x.id) || {}).bucketHash;
  const kindB = [WEAPON_B, ARMOR_B].find(bs => loNow.items.some(x => exoIds.has(x.id) && bs.includes(bucketOf(x))));
  if (kindB){
    const exoB = bucketOf(loNow.items.find(x => exoIds.has(x.id) && kindB.includes(bucketOf(x)))), other = kindB.find(b => b !== exoB);
    await p.click('[data-lo-edit="' + id + '"]'); await p.click('[data-ed-slot="' + other + '"]');
    const picks = await p.$$eval("#ed-pick-list [data-ed-pick]", b => b.map(x => x.dataset.edPick));
    check("edit: with an exotic in the loadout, another slot of that kind offers only Legendary and below, and says why", picks.length > 0 && picks.every(x => !exoIds.has(x)) && /already has an exotic/.test(await p.textContent("#ed-pick-list")), picks.length + " picks");
    await p.keyboard.press("Escape"); await p.keyboard.press("Escape");
  } else check("edit: the sample loadout has an exotic", false);
  if (!await p.locator('[data-lo-del="' + id + '"]').isVisible()) await p.click('[data-lo-pick="r-' + id + '"]');
  const del = p.locator("[data-lo-del]").first(); await del.click();
  check("loadouts: one tap deletes, with Undo in the toast", await p.locator('[data-lo-pick^="r-"]').count() === 0 && /^Deleted /.test(await p.textContent("#locker-toast")) && await p.isVisible("#locker-toast .toast-action"));
  await p.click("#locker-toast .toast-action");
  check("loadouts: Undo puts the loadout back", await p.locator('[data-lo-pick^="r-"]').count() === 1 && /Put .* back/.test(await p.textContent("#locker-toast")));
  await p.locator("[data-lo-del]").first().click();
  check("loadouts: deleting again sticks", await p.locator('[data-lo-pick^="r-"]').count() === 0);
  check("loadouts: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- Builder (armor optimizer, its own tab) ----------
await section("Builder", async () => {
  const p = await open({ hash: "#builder" });
  let v;
  check("builder: #builder opens the tab", await p.isVisible("#view-builder"));
  const rows = "#view-builder tr.ab-row";
  const firstStats = pg => pg.$$eval(rows, r => r.map(x => +x.querySelector("td.ab-stat").textContent.replace(/\D/g, "")));
  const rowNames = pg => pg.$$eval(rows, r => r.map(x => [...x.querySelectorAll(".ab-icons img")].map(i => i.alt).join("|")));
  const rowIds = pg => pg.$$eval(rows, r => r.map(x => [...x.querySelectorAll(".ab-icons img")].map(i => i.dataset.id)));
  // Best total first, minimums and an Exotic respected; Equip and Save work.
  await p.click("#opt-go"); await p.waitForSelector(rows);
  const totals = await p.$$eval(rows + " td.ab-total", t => t.map(x => +x.textContent.replace(/\D/g, "")));
  check("builder: a table of armor sets, best total first, 25 a page", totals.length >= 1 && totals.length <= 25 && totals.every((t, k) => k === 0 || t <= totals[k - 1]) && await p.locator(".ab-detail .opt-piece").count() === 5, totals.join(","));
  check("builder: the best set opens with its pieces, and focus goes to Equip", await p.evaluate(() => document.activeElement && document.activeElement.dataset.optEquip === "0"));
  if (await p.$("#opt-more")){
    await p.click("#opt-more");
    check("builder: Show more adds the next page", await p.locator(rows).count() > totals.length);
  }
  const s2 = await p.getAttribute("[data-opt-sort]:nth-of-type(1)", "data-opt-sort");
  await p.locator("[data-opt-sort]").first().click();
  const byFirst = await firstStats(p);
  check("builder: a stat's header sorts by it", byFirst.every((t, k) => k === 0 || t <= byFirst[k - 1]) && await p.getAttribute("[data-opt-sort]", "aria-pressed") === "true", s2 + ": " + byFirst.slice(0, 8).join(","));
  await p.click('[data-opt-sort="total"]');
  const firstStat = await p.getAttribute("[data-opt-min]", "data-opt-min");
  const slide = p.locator('[data-opt-slide="' + firstStat + '"]');
  await slide.focus(); for (let k = 0; k < 4; k++) await p.keyboard.press("ArrowRight");
  const slid = await p.inputValue("#opt-min-" + firstStat);
  await p.fill("#opt-min-" + firstStat, "150");
  check("builder: each stat's slider stops every 5 and moves with its number box", slid === "20" && await slide.inputValue() === "150" && await p.locator(".opt-ticks").first().textContent() === "050100150200", slid);
  await p.fill("#opt-min-" + firstStat, "0");
  const topFirst = Math.max(...await firstStats(p));
  await p.fill("#opt-min-" + firstStat, String(topFirst)); await p.click("#opt-go"); await p.waitForTimeout(800);
  check("builder: every result meets the minimums", await p.locator(rows).count() >= 1 && (await firstStats(p)).every(v => v >= topFirst));
  const statIds = await p.$$eval("[data-opt-min]", i => i.map(x => x.dataset.optMin));
  for (const h of statIds) await p.fill("#opt-min-" + h, "200");
  await p.click("#opt-go"); await p.waitForTimeout(800);
  check("builder: impossible minimums say so", /No armor set meets/.test(await p.textContent("#view-builder")));
  for (const h of statIds) await p.fill("#opt-min-" + h, "0");
  const exo = await p.$$eval(".ab-exo[data-opt-exo]", o => o.map(x => [x.dataset.optExo, x.dataset.optExo]));
  check("builder: one Exotic button per Exotic, with its icon", exo.length > 0 && new Set(exo.map(x => x[0])).size === exo.length && await p.locator(".ab-exo img").count() === exo.length);
  if (exo.length){
    await p.locator(".ab-exo").first().click();
    check("builder: picking an Exotic names it and marks its button", await p.getAttribute(".ab-exo >> nth=0", "aria-pressed") === "true" && await p.textContent(".ab-exo-name") === exo[0][1]);
    await p.click("#opt-go"); await p.waitForSelector(rows);
    check("builder: a chosen Exotic is in every result", (await rowNames(p)).every(t => t.includes(exo[0][1])));
    check("builder: the Exotic is marked as one, like the Locker's tiles", (await p.$$eval(rows, b => b.map(x => [...x.querySelectorAll(".ab-icons img.tier-6")].map(e => e.alt)))).every(n => n.length === 1 && n[0].startsWith(exo[0][1]) && n[0].includes("(Exotic)")) &&
      (await p.$$eval(".opt-piece.tier-6 b", b => b.map(e => e.textContent))).every(n => n.startsWith(exo[0][1]) && n.includes("(Exotic)")));
    await p.click('[data-opt-exo="none"]'); await p.click("#opt-go"); await p.waitForSelector(rows);
    check("builder: No Exotic leaves them all out", (await rowNames(p)).every(t => !exo.some(([, n]) => t.includes(n))));
  }
  // Stat mods and masterworking (D2ArmorPicker's maths): no mods and no masterworking is the bare search;
  // with them, a stat past what the armor has alone is met with mods, and every stat says how high it can go.
  await p.click('[data-opt-exo="any"]'); await p.selectOption("#opt-mods", "0"); await p.uncheck("#opt-mw"); await p.uncheck("#opt-tune");
  await p.click("#opt-go"); await p.waitForSelector(rows);
  const bare = Math.max(...await firstStats(p));
  check("builder: with no stat mods and no masterworking, results have neither", await p.locator(".ab-modlist").count() === 0 && !/masterwork it/.test(await p.textContent(".ab-main")));
  // Tuning (Tier 5): a stat past what the armor alone reaches, met with a "+X / -Y" tuning mod.
  // (On the sample Warlock: a Tier 5 piece tuned to a stat its best sets lack.)
  const homeChar = await p.getAttribute('[data-opt-char][aria-pressed="true"]', "data-opt-char");
  await p.locator("[data-opt-char]").last().click(); await p.check("#opt-mw");
  await p.click("#opt-go"); await p.waitForTimeout(400);
  const reachOff = await p.$$eval(".opt-reach", r => r.map(x => +x.textContent.replace(/\D/g, "")));
  await p.check("#opt-tune"); await p.click("#opt-go"); await p.waitForTimeout(400);
  const reachOn = await p.$$eval(".opt-reach", r => r.map(x => +x.textContent.replace(/\D/g, "")));
  const tk = reachOn.findIndex((v, k) => v >= reachOff[k] + 5);
  check("builder: tuning mods raise how high a stat can go", tk >= 0 && reachOn.every((v, k) => v >= reachOff[k]), reachOff.join(",") + " -> " + reachOn.join(","));
  if (tk >= 0){
    await p.fill("#opt-min-" + statIds[tk], String(reachOn[tk])); await p.click("#opt-go"); await p.waitForSelector(rows);
    check("builder: a set that needs one names its tuning mod", (await firstStats(p)).length >= 1 && /^Tuning\+\S+ \/ -/.test((await p.textContent(".opt-tune-line")) || "") && /Tuning ×\d/.test(await p.textContent(rows + ":first-child .ab-mods")), await p.textContent(".ab-detail"));
    await p.fill("#opt-min-" + statIds[tk], "0");
  }
  await p.click('[data-opt-char="' + homeChar + '"]'); await p.uncheck("#opt-mw"); await p.uncheck("#opt-tune");
  await p.click("#opt-go"); await p.waitForSelector(rows);
  await p.selectOption("#opt-mods", "5"); await p.check("#opt-mw");
  await p.fill("#opt-min-" + firstStat, String(Math.min(200, bare + 20))); await p.click("#opt-go"); await p.waitForSelector(rows);
  const modded = await firstStats(p);
  check("builder: stat mods reach a stat the armor alone can't, and the results list them", modded.every(v => v >= Math.min(200, bare + 20)) && await p.locator(rows + ":first-child .ab-modlist").count() === 1 && await p.locator(".opt-mods-line:not(.opt-tune-line)").count() === 1, modded.join(",") + " vs " + bare);
  const reach = await p.$$eval(".opt-reach", r => r.map(x => x.textContent));
  check("builder: every stat says how high it can go", reach.length === 6 && reach.every(t => /^up to \d+$/.test(t)) && +reach[0].replace(/\D/g, "") >= Math.min(200, bare + 20), reach.join(" | "));
  await p.fill("#opt-min-" + firstStat, "0"); await p.click("#opt-go"); await p.waitForSelector(rows);
  await p.waitForTimeout(800); // let the results and toast finish fading in (axe flaked mid-transition)
  v = await axe(p); check("builder passes axe", !v.length, v.join(", "));
  await p.click('[data-opt-equip="0"]'); await idle(p);
  check("builder: Equip puts the set on the character", /Equipped the optimized armor/.test(await toastText(p)), await toastText(p));
  const before = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo") || "[]").length);
  await p.click('[data-opt-save="0"]');
  const optSaved = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).slice(-1)[0]);
  check("builder: Save as loadout stores the 5 pieces", optSaved.items.length === 5 && /^Optimized /.test(optSaved.name) && (await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).length)) === before + 1);
  // Fragments on the equipped subclass count; a piece can be always used or left out (and undone).
  await p.click("#opt-go"); await p.waitForSelector(rows);
  const onFrags = await p.locator('.ab-frag[aria-pressed="true"]').count();
  if (onFrags){
    const withF = await p.$$eval(rows + ":first-child td.ab-stat", s => s.map(x => x.textContent).join(" "));
    check("builder: the equipped subclass's stat fragments start picked, with what they add", /your equipped fragments/.test(await p.textContent(".ab-frag-sum")) && /[+−]10/.test(await p.textContent(".ab-frag-sum")));
    await p.locator('.ab-frag[aria-pressed="true"]').first().click(); await p.click("#opt-go"); await p.waitForTimeout(500);
    const noF = await p.$$eval(rows + ":first-child td.ab-stat", s => s.map(x => x.textContent).join(" "));
    check("builder: turning a fragment off changes the totals and offers the equipped ones back", withF !== noF && await p.locator('.ab-frag[aria-pressed="true"]').count() === onFrags - 1 && await p.isVisible("#opt-frag-reset"), withF + " vs " + noF);
    await p.click('[data-opt-frag-el="stasis"]');
    check("builder: each element lists its stat fragments (Stasis's Whispers too)", (await p.$$eval(".ab-frag b", b => b.map(x => x.textContent))).filter(n => /^Whisper of/.test(n)).length >= 5 && await p.locator('.ab-frag[aria-pressed="true"]').count() === 0);
    await p.click("#opt-frag-reset"); await p.click("#opt-go"); await p.waitForSelector(rows);
    check("builder: Use equipped puts them back", await p.locator('.ab-frag[aria-pressed="true"]').count() === onFrags);
  } else check("builder: the sample character has fragments with stats", false);
  await p.locator("[data-opt-open]").nth(1).click();
  const pinKey = await p.getAttribute("[data-opt-piece]", "data-opt-piece"), pinId = pinKey.split(":")[1];
  await p.click('[data-opt-piece="' + pinKey + '"]'); await p.click("[data-opt-lock]"); await p.waitForTimeout(800);
  check("builder: Always use it puts that piece in every result, with a chip to undo it", (await rowIds(p)).every(x => x.includes(pinId)) && await p.locator("[data-opt-unlock]").count() >= 1);
  const skipKey = (await p.$$eval("[data-opt-piece]", b => b.map(x => x.dataset.optPiece))).find(k => !k.endsWith(":" + pinId)), skipId = skipKey.split(":")[1];
  await p.click('[data-opt-piece="' + skipKey + '"]'); await p.click("[data-opt-skip]"); await p.waitForTimeout(800);
  check("builder: Leave it out keeps that piece out of every result", (await rowIds(p)).every(x => !x.includes(skipId)) && await p.locator("[data-opt-unskip]").count() === 1);
  v = await axe(p); check("builder: pinned and left-out pieces pass axe", !v.length, v.join(", "));
  await p.click("[data-opt-unskip]"); await p.waitForTimeout(600); await p.click(".opt-pin[data-opt-unlock]"); await p.waitForTimeout(600);
  check("builder: both undo", await p.locator(".opt-pin").count() === 0);
  // Armor filters: lowest tier and older (untiered) armor.
  await p.click(".ab-filters summary"); await p.uncheck("#opt-legacy"); await p.selectOption("#opt-tier", "3");
  await p.click("#opt-go"); await p.waitForSelector(rows);
  const used = await p.$$eval(".ab-used li", l => l.map(x => x.textContent));
  check("builder: armor filters narrow the search and show in the strip", used.includes("Tier 3+") && used.includes("No older armor") && await p.isVisible("#opt-blues") &&
    /Checked \d+ armor pieces/.test(await p.textContent(".opt-note")), used.join(" / "));
  await p.selectOption("#opt-tier", "0"); await p.check("#opt-legacy");
  // Set bonuses: what each set gets, two 2-pieces at once, and a strip of what the search used.
  check("builder: the results list what the search used", (await p.$$eval(".ab-used li", l => l.map(x => x.textContent))).includes("Up to 5 stat mods"));
  const setOpts = await p.$$eval("#opt-set option", o => o.slice(1).map(x => [x.value, x.textContent]));
  const deA = setOpts.find(x => x[1] === "Deep Explorer"), deB = setOpts.find(x => x[1] === "Legacy's Oath");
  if (deA && deB){
    await p.selectOption("#opt-set", deA[0]); await p.selectOption("#opt-set2", deB[0]); await p.click("#opt-go"); await p.waitForSelector(rows);
    const got = await p.$$eval(rows, r => r.map(x => [...x.querySelectorAll(".ab-set")].map(e => e.textContent.trim())));
    check("builder: two 2-piece set bonuses at once, both in every result", got.length > 0 && got.every(x => x.includes("Deep Explorer 2") && (x.includes("Legacy's Oath 2") || x.includes("Legacy's Oath 4"))) &&
      (await p.$$eval(".ab-used li", l => l.map(x => x.textContent))).includes("Legacy's Oath 2-piece"), JSON.stringify(got.slice(0, 3)));
    check("builder: an opened set names its set bonus perks", /2-piece \S/.test(await p.textContent(".opt-set-line")), await p.textContent(".opt-set-line"));
    v = await axe(p); check("builder: set bonuses pass axe", !v.length, v.join(", "));
    await p.selectOption("#opt-setn", "4");
    check("builder: a 4-piece leaves no room for a second set", await p.isDisabled("#opt-set2"));
    await p.selectOption("#opt-set", "");
  } else check("builder: the sample Titan has Deep Explorer and Legacy's Oath", false);
  // Similar armor: groups of look-alike stat spreads (D2AP's clustering).
  await p.click('[data-ab-mode="similar"]'); await p.click("#sim-go"); await p.waitForSelector(".ab-group");
  const groups = await p.$$eval(".ab-group", g => g.map(x => +x.querySelector(".ab-group-title .muted").textContent.replace(/\D/g, "")));
  const total = +(await p.textContent(".ab-head")).match(/(\d+) pieces/)[1];
  check("builder: Similar armor makes the asked number of groups covering every piece", groups.length === 10 && groups.reduce((a, b) => a + b, 0) === total &&
    await p.locator(".ab-group").first().locator(".ab-bar").count() === 6, groups.join(","));
  await p.click('[data-sim-cls="2"]'); await p.waitForSelector(".ab-group");
  check("builder: Similar armor's class filter narrows the pieces", +(await p.textContent(".ab-head")).match(/(\d+) pieces/)[1] < total);
  v = await axe(p); check("builder: Similar armor passes axe", !v.length, v.join(", "));
  const firstN = await p.$eval(".ab-group", g => +g.querySelector(".ab-group-title .muted").textContent.replace(/\D/g, ""));
  await p.locator("[data-sim-show]").first().click(); await p.waitForTimeout(600);
  check("builder: Show in Gear lists just that group", await p.evaluate(() => document.querySelectorAll("#buckets .item-tile[data-id]:not([hidden])").length) === firstN &&
    (await p.inputValue("#locker-search")).startsWith("id:"));
  await p.fill("#locker-search", ""); await p.click("#tab-builder");
  await p.click('[data-ab-mode="faq"]'); await p.waitForSelector(".ab-faq");
  check("builder: the FAQ pill shows the Builder questions", await p.locator(".ab-faq-q").count() >= 5);
  v = await axe(p); check("builder: the FAQ passes axe", !v.length, v.join(", "));
  await p.click('[data-ab-mode="find"]');
  check("builder: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  // Real path: Equip with stat mods sends them to Bungie, one per piece.
  const STAT_MODS = new Set([4183296050, 1180408010, 4204488676, 1435557120, 2724608735, 4287799666, 1703647492, 2532323436, 1237786518, 4021790309, 350061697, 2639422088]);
  const rp = await open({ real: true, hash: "#builder" });
  await rp.waitForSelector("#opt-go");
  await rp.click("#opt-go"); await rp.waitForSelector(rows);
  const rBare = Math.max(...await firstStats(rp));
  await rp.fill("#opt-min-" + firstStat, String(Math.min(200, rBare + 20))); await rp.click("#opt-go"); await rp.waitForSelector(rows);
  const want = (await rp.textContent(".opt-mods-line:not(.opt-tune-line)")).match(/\+\d+( ×\d)?/g).reduce((n, m) => n + (+(m.split("×")[1] || 1)), 0);
  rp.calls.length = 0;
  await rp.click('[data-opt-equip="0"]'); await idle(rp);
  const put = rp.calls.filter(c => c.ep === "InsertSocketPlugFree" && STAT_MODS.has(+c.body.plug.plugItemHash));
  const TUNE = await rp.evaluate(() => Object.keys(RallyFlagOptimizerData.tuning).concat(RallyFlagOptimizerData.balanced).map(Number));
  const tuned = (await rp.textContent(".opt-tune-line").catch(() => "")) || "";
  check("builder: Equip puts the set's tuning mods in", !tuned || rp.calls.some(c => c.ep === "InsertSocketPlugFree" && TUNE.includes(+c.body.plug.plugItemHash)), tuned);
  check("builder: Equip puts the set's stat mods in, on different pieces", put.length >= want && new Set(put.map(c => c.body.itemId)).size === put.length && /Equipped the optimized armor/.test(await toastText(rp)), want + " wanted, " + put.length + " sent; " + await toastText(rp));
  await rp.context_.close();
});

// ---------- 4. In-game loadouts, real path (mocked Bungie) ----------
await section("In-game loadouts", async () => {
  const p = await open({ real: true, hash: "#loadouts" });
  p.calls.length = 0;
  await p.click('[data-lo-pick="g-' + TITAN + '-1"]'); await p.click('[data-game-lo="1"][data-to="' + TITAN + '"]'); await idle(p);
  const eq = p.calls.find(c => c.ep === "Loadouts/EquipLoadout");
  check("in-game: missing items move over, then EquipLoadout", p.calls.some(c => c.ep === "TransferItem") && eq && eq.body.loadoutIndex === 1 && eq.body.characterId === TITAN, JSON.stringify(p.calls.map(c => c.ep)));
  check("in-game: Beta shows as on", /Equipped 8 of 8/.test(await p.evaluate(() => document.querySelector("#view-loadouts .lo-detail:not([hidden]) .lo-status").textContent)));
  // Name, icon and colour (Destiny's own choices).
  await p.click('[data-game-edit="' + TITAN + ':1"]');
  check("in-game edit: the editor opens on the name list", await p.evaluate(() => document.activeElement && document.activeElement.id === "ge-name"));
  const opts = await p.$$eval("#ge-name option", o => o.map(x => ({ v: x.value, t: x.textContent })));
  const icons = await p.$$eval("[data-ge-icons]", b => b.map(x => x.dataset.geIcons)), colors = await p.$$eval("[data-ge-colors]", b => b.map(x => x.dataset.geColors));
  check("in-game edit: Destiny's lists are offered", opts.length >= 20 && icons.length >= 20 && colors.length >= 20, opts.length + "/" + icons.length + "/" + colors.length);
  const pick = { name: opts[3], icon: icons[4], color: colors[5] };
  await p.selectOption("#ge-name", pick.name.v); await p.click('[data-ge-icons="' + pick.icon + '"]'); await p.click('[data-ge-colors="' + pick.color + '"]');
  check("in-game edit: the preview follows the picks", (await p.textContent(".ge-preview")).includes(pick.name.t) && await p.getAttribute('[data-ge-colors="' + pick.color + '"]', "aria-pressed") === "true");
  p.calls.length = 0;
  await p.click(".ge-editor [type=submit]"); await idle(p);
  const upd = p.calls.find(c => c.ep === "Loadouts/UpdateLoadoutIdentifiers");
  check("in-game edit: Save sends UpdateLoadoutIdentifiers with the picks", upd && upd.body.loadoutIndex === 1 && upd.body.characterId === TITAN && String(upd.body.nameHash) === pick.name.v && String(upd.body.iconHash) === pick.icon && String(upd.body.colorHash) === pick.color, JSON.stringify(upd && upd.body));
  check("in-game edit: the tile shows the new name", (await p.textContent('[data-lo-pick="g-' + TITAN + '-1"]')).includes(pick.name.t) && !(await p.locator(".ge-editor").count()));
  await p.waitForTimeout(2500); await idle(p);
  check("in-game edit: kept after a re-sync with Bungie's older copy", (await p.textContent('[data-lo-pick="g-' + TITAN + '-1"]')).includes(pick.name.t));
  if (!(await p.isVisible('[data-game-edit="' + TITAN + ':1"]'))) await p.click('[data-lo-pick="g-' + TITAN + '-1"]');
  await p.click('[data-game-edit="' + TITAN + ':1"]'); await p.selectOption("#ge-name", opts[0].v); p.calls.length = 0; await p.keyboard.press("Escape");
  check("in-game edit: Escape cancels without saving", !(await p.locator(".ge-editor").count()) && !p.calls.length && await p.evaluate(k => document.activeElement.dataset.gameEdit === k, TITAN + ":1"));
  // Filled slots show, and the empty ones as one tile (the first free slot) that saves what the character wears now.
  const freeTile = '.lo-tile.empty[data-lo-pick^="g-' + TITAN + '-"]';
  check("in-game slots: empty slots are one tile that counts them", await p.locator(freeTile).count() === 1 && /Free slots \(7\)/.test(await p.textContent(freeTile)) && await p.locator('[data-lo-pick^="g-' + TITAN + '-"]').count() === 4);
  const FI = (await p.getAttribute(freeTile, "data-lo-pick")).split("-").pop();
  await p.click('[data-lo-pick="g-' + TITAN + '-' + FI + '"]');
  check("in-game slots: an empty slot opens on Save current gear", /current gear here/.test(await p.textContent(".ge-editor [type=submit]")));
  const nm = await p.$$eval("#ge-name option", o => o.map(x => ({ v: x.value, t: x.textContent })));
  await p.selectOption("#ge-name", nm[6].v);
  p.calls.length = 0;
  await p.click(".ge-editor [type=submit]"); await idle(p);
  const snap = p.calls.find(c => c.ep === "Loadouts/SnapshotLoadout");
  check("in-game slots: Save sends SnapshotLoadout with the name", snap && snap.body.loadoutIndex === +FI && snap.body.characterId === TITAN && String(snap.body.nameHash) === nm[6].v, JSON.stringify(snap && snap.body));
  const tile5 = () => p.textContent('[data-lo-pick="g-' + TITAN + '-' + FI + '"]');
  check("in-game slots: the slot now holds the gear", (await tile5()).includes(nm[6].t) && await p.locator('.lo-tile.empty[data-lo-pick="g-' + TITAN + '-' + FI + '"]').count() === 0);
  if (!(await p.isVisible('[data-game-snap="' + TITAN + ':' + FI + '"]'))) await p.click('[data-lo-pick="g-' + TITAN + '-' + FI + '"]');
  check("in-game slots: it reads as on", /Equipped 8 of 8 · subclass on/.test(await p.evaluate(() => document.querySelector("#view-loadouts .lo-detail:not([hidden]) .lo-status").textContent)));
  p.calls.length = 0;
  await p.click('[data-game-snap="' + TITAN + ':' + FI + '"]');
  check("in-game slots: Replace asks first", !p.calls.length && /Tap again/.test(await p.textContent('[data-game-snap="' + TITAN + ':' + FI + '"]')));
  await p.click('[data-game-snap="' + TITAN + ':' + FI + '"]'); await idle(p);
  check("in-game slots: Replace sends SnapshotLoadout keeping the name", p.calls.some(c => c.ep === "Loadouts/SnapshotLoadout" && c.body.loadoutIndex === +FI && String(c.body.nameHash) === nm[6].v));
  if (!(await p.isVisible('[data-game-clear="' + TITAN + ':' + FI + '"]'))) await p.click('[data-lo-pick="g-' + TITAN + '-' + FI + '"]');
  p.calls.length = 0;
  await p.click('[data-game-clear="' + TITAN + ':' + FI + '"]'); await p.click('[data-game-clear="' + TITAN + ':' + FI + '"]'); await idle(p);
  check("in-game slots: Clear sends ClearLoadout and empties the slot", p.calls.some(c => c.ep === "Loadouts/ClearLoadout" && c.body.loadoutIndex === +FI) && await p.locator('.lo-tile.empty[data-lo-pick="g-' + TITAN + '-' + FI + '"]').count() === 1);
  await p.waitForTimeout(2500); await idle(p);
  check("in-game slots: still empty after a re-sync with Bungie's older copy", await p.locator('.lo-tile.empty[data-lo-pick="g-' + TITAN + '-' + FI + '"]').count() === 1);
  await p.context_.close();
});

// ---------- 5. DIM import: choose your copies (sample data) ----------
await section("DIM import", async () => {
  const beta = DEMO.characterLoadouts.data[TITAN].loadouts[1].items.map(x => x.itemInstanceId).filter(id => hashOf(id) && !allItems.find(i => i.itemInstanceId === id && i.bucketHash === SUBCLASS_BUCKET));
  // With a subclass and its choices (the Titan's own), like a real DIM link.
  const sc = [].concat(DEMO.characterEquipment.data[TITAN].items).find(i => i.bucketHash === SUBCLASS_BUCKET);
  const scOver = {}; DEMO.itemComponents.sockets.data[sc.itemInstanceId].sockets.forEach((x, k) => { if (x.plugHash) scOver[k] = x.plugHash; });
  const fixture = { id: "chk001", name: "Friend link", classType: 0, equipped: beta.map((id, k) => ({ id: "7000000" + k, hash: hashOf(id) })).concat([{ id: "1", hash: sc.itemHash, socketOverrides: scOver }]), unequipped: [], parameters: { mods: [] } };
  const p = await open({ hash: "#loadouts", relay: fixture });
  await p.fill("#lo-dim", "https://dim.gg/chk001/x"); await p.click("#lo-dim-go"); await p.waitForSelector("#lo-h-review");
  check("dim: someone else's link opens Choose your copies first", await p.locator('[data-lo-pick="r-dim-chk001"]').count() === 0 && await p.locator(".pick-slot").count() === beta.length);
  check("dim: copies show their perks", await p.locator(".pick .pick-perk").count() > 0);
  check("dim: before saving, it shows the subclass and the choices it will set, names open", await p.locator(".lo-review .lo-build .lo-mini").count() >= 10 && await p.locator(".lo-review .lo-names[open] dt", { hasText: "Aspects" }).count() === 1);
  await p.click("#lo-review-save");
  const stored = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === "dim-chk001"));
  check("dim: saving stores your own copies (nothing greyed out)", stored && stored.items.every(x => !x.id.startsWith("7000000")) && await p.locator(".lo-detail:not([hidden]) .lo-mini.gone").count() === 0, JSON.stringify(stored && stored.items));
  await p.fill("#lo-dim", "https://dim.gg/chk001/x"); await p.click("#lo-dim-go"); await p.waitForSelector("#lo-h-review"); await p.click("#lo-review-cancel");
  check("dim: Don't import leaves nothing behind", await p.locator("#lo-h-review").count() === 0 && await p.locator('[data-lo-pick="r-dim-chk001"]').count() === 1);
  await p.fill("#lo-dim", "hello"); await p.click("#lo-dim-go"); await p.waitForTimeout(500);
  check("dim: a non-link explains itself", /DIM loadout link/.test(await toastText(p)), await toastText(p));
  // One exotic weapon at a time: a link with two exotic weapons in different
  // slots offers no exotic for the second once the first has one.
  await p.click("#tab-gear"); await p.fill("#locker-search", "is:exotic is:weapon"); await p.waitForTimeout(400);
  const exo = await p.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id));
  const byBucket = new Map(); for (const id of exo){ const it = allItems.find(i => i.itemInstanceId === id); if (it && !byBucket.has(it.bucketHash)) byBucket.set(it.bucketHash, it.itemHash); }
  const two = [...byBucket.values()].slice(0, 2);
  await p.fill("#locker-search", ""); await p.click("#tab-loadouts");
  if (two.length === 2){
    await p.context_.unroute(RELAY + "**"); await p.context_.route(RELAY + "**", r => r.fulfill(json({ id: "chk009", name: "Two exotics", classType: 0, equipped: two.map((h, k) => ({ id: "8000000" + k, hash: h })), unequipped: [], parameters: { mods: [] } })));
    await p.fill("#lo-dim", "https://dim.gg/chk009/x"); await p.click("#lo-dim-go"); await p.waitForSelector("#lo-h-review");
    const slots = await p.$$eval(".lo-review .pick-slot", s => s.map(x => ({ picks: x.querySelectorAll(".pick[data-pick]:not(.pick-empty)").length, note: /already has an exotic weapon/.test(x.textContent) })));
    check("dim: with an exotic weapon in one slot, the other weapon slot offers no exotic and says why", slots.length === 2 && slots[0].picks > 0 && !slots[0].note && slots[1].picks === 0 && slots[1].note, JSON.stringify(slots));
    // Leave the first empty: the second can have its exotic.
    await p.click('.lo-review .pick-slot:first-of-type .pick-empty');
    check("dim: emptying that slot offers the exotic in the other one again", await p.locator(".lo-review .pick-slot").nth(1).locator(".pick[data-pick]:not(.pick-empty)").count() > 0);
    await p.click("#lo-review-cancel");
  } else check("dim: sample data has exotic weapons in two slots", false, String(two.length));
  check("dim: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 5b. Shaders and ornaments: choose them per slot ----------
await section("Shaders and ornaments", async () => {
  const p = await open({ hash: "#loadouts" });
  await p.fill("#lo-name", "Fashion"); await p.click('[data-lo-save="' + TITAN + '"]');
  const read = () => p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.name === "Fashion"));
  const lo = await read(), id = lo.id, helmet = 3448274439;
  const ready = sel => p.waitForFunction(s => document.querySelectorAll(s + " .cos-btn:not([disabled])").length === 16, sel, { timeout: 90000 });
  // After creation: Edit > Choose shows a Shader and an Ornament button per slot.
  await p.click('[data-lo-edit="' + id + '"]'); await p.click("#ed-cos"); await ready(".lo-edit");
  check("cosmetics: the editor has a Shader and an Ornament button for each slot", await p.locator(".lo-edit .cos-row").count() === 8);
  // A button opens a searchable list of what you own for that piece.
  await p.click('[data-cos-open="' + helmet + ':sh"]');
  check("cosmetics: a button opens a search box (focused) and the owned list", await p.evaluate(() => document.activeElement.classList.contains("cos-q")) && await p.locator(".cos-panel .cos-opt").count() > 50 && /\d+ you own/.test(await p.textContent(".cos-count")));
  const name = await p.$eval('.cos-opt:nth-child(7) span', x => x.textContent), part = name.slice(1, 6).toLowerCase();
  await p.keyboard.type(part);
  const shown = await p.$$eval(".cos-opt:not([hidden])", o => o.map(x => x.textContent));
  check("cosmetics: typing filters the list", shown.includes(name) && shown.every(t => t === "Don't change" || t.toLowerCase().includes(part)) && /match/.test(await p.textContent(".cos-count")), shown.join(", "));
  await p.click('.cos-opt:not([hidden]) >> text="' + name + '"');
  check("cosmetics: picking one closes the list and shows it on the button, focus back on it", await p.locator(".cos-panel").count() === 0 && (await p.textContent('[data-cos-open="' + helmet + ':sh"]')).startsWith(name) && await p.evaluate(h => document.activeElement.dataset.cosOpen === h + ":sh", helmet));
  await p.click('[data-cos-open="' + helmet + ':orn"]'); await p.click('.cos-panel [data-cos-set="0"]');
  await p.click('[data-cos-open="' + helmet + ':orn"]'); await p.keyboard.press("Escape");
  check("cosmetics: Escape closes the list and keeps the editor open", await p.locator(".cos-panel").count() === 0 && await p.locator(".lo-edit").count() === 1);
  await p.click('[data-cos-open="' + helmet + ':sh"]');
  const v = await axe(p); check("cosmetics: the picker passes axe", !v.length, v.join(", "));
  await p.keyboard.press("Escape");
  await p.click("#ed-save"); await p.waitForTimeout(300);
  const after = (await read()).cosmetics[helmet] || [];
  check("cosmetics: the picked shader is saved, and Don't change leaves the ornament out", after.length === 1 && after[0] !== (lo.cosmetics[helmet] || [])[0], JSON.stringify(after));
  // At import: a DIM link with shaders/ornaments stops to choose them, even with every item owned.
  const fixture = { id: "chk010", name: "Fashion import", classType: 0, equipped: lo.items.map(x => ({ id: x.id, hash: x.hash })), unequipped: [], parameters: { mods: [], modsByBucket: lo.cosmetics } };
  await p.context_.unroute(RELAY + "**"); await p.context_.route(RELAY + "**", r => r.fulfill(json(fixture)));
  await p.fill("#lo-dim", "https://dim.gg/chk010/x"); await p.click("#lo-dim-go"); await p.waitForSelector("#lo-h-review");
  check("cosmetics: importing shows every slot (your own items chosen) and the shaders and ornaments", await p.locator(".lo-review .cos-row").count() === 8 && await p.locator(".lo-review .pick-slot").count() === 8 && await p.locator(".lo-review .pick.on[data-pick]:not(.pick-empty)").count() === 8);
  // Swap one for another of yours: Choose a different helmet lists every other helmet, searchable.
  const helmSlot = lo.items.findIndex(x => bucketOfDemo(x.id) === helmet);
  await p.click('[data-pick-more="' + helmSlot + '"]');
  const others = await p.locator(".pick-slot").nth(helmSlot).locator(".pick-others .pick").count();
  const ownHelmets = allItems.filter(i => i.bucketHash === helmet && i.itemInstanceId !== lo.items[helmSlot].id && i.itemInstanceId).length;
  check("import: Choose a different helmet lists your other helmets, search focused", others > 0 && others <= ownHelmets && await p.evaluate(k => document.activeElement.dataset.pickQ === String(k), helmSlot), others + " of " + ownHelmets);
  const otherName = await p.locator(".pick-slot").nth(helmSlot).locator(".pick-others .pick b").first().textContent();
  await p.fill('[data-pick-q="' + helmSlot + '"]', "zzzz"); await p.waitForTimeout(400);
  check("import: the search narrows the list", await p.locator(".pick-slot").nth(helmSlot).locator(".pick-others .pick").count() === 0 && /0 matches/.test(await p.locator(".pick-slot").nth(helmSlot).textContent()));
  await p.fill('[data-pick-q="' + helmSlot + '"]', ""); await p.waitForTimeout(400);
  await p.locator(".pick-slot").nth(helmSlot).locator(".pick-others .pick").first().click();
  check("import: picking one swaps the helmet", (await p.locator(".pick-slot").nth(helmSlot).locator(".pick.on b").first().textContent()).startsWith(otherName.replace(/Chosen$/, "").trim()));
  const dimLabels = async () => { await ready(".lo-review"); return p.$$eval(".lo-review .cos-btn", b => b.map(x => x.textContent)); };
  const fromDim = await dimLabels();
  await p.click("[data-cos-none]");
  check("cosmetics: Don't change any clears DIM's picks", (await dimLabels()).every(t => t.startsWith("Don't change")));
  await p.click("[data-cos-from]");
  check("cosmetics: Use DIM's picks puts them back", JSON.stringify(await dimLabels()) === JSON.stringify(fromDim) && fromDim.some(t => !t.startsWith("Don't change")));
  await p.click('.lo-review [data-cos-open="' + helmet + ':sh"]'); await p.click('.lo-review .cos-panel [data-cos-set="0"]');
  await p.click("#lo-review-save"); await p.waitForTimeout(300);
  const imp = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:demo")).find(x => x.id === "dim-chk010"));
  check("import: the swapped helmet is what's saved", imp && imp.items[helmSlot] && imp.items[helmSlot].id !== lo.items[helmSlot].id, JSON.stringify(imp && imp.items[helmSlot]));
  check("cosmetics: the import saves what you chose (the helmet keeps DIM's ornament, not its shader)", imp && JSON.stringify(Object.keys(imp.cosmetics).sort()) === JSON.stringify(Object.keys(lo.cosmetics).sort()) &&
    (imp.cosmetics[helmet] || []).length === (lo.cosmetics[helmet] || []).length - 1, JSON.stringify(imp && imp.cosmetics) + " vs " + JSON.stringify(lo.cosmetics));
  check("cosmetics: no script errors", !p.errors.length, p.errors.join("; "));
  // Only what you own: with Bungie's plug sets, a piece lists the unlocked ones (and Default) only.
  const helm = lo.items.find(x => bucketOfDemo(x.id) === helmet);
  // The helmet's shader socket: the one whose default plug is "Default Shader"; its plug set lists every shader.
  const { shaderSet, hashes } = await p.evaluate(async h => {
    const get = async (k, x) => (await (await fetch("https://www.bungie.net/Platform/Destiny2/Manifest/" + k + "/" + x + "/", { headers: { "X-API-Key": window.RallyFlagAPI.BUNGIE_API_KEY } })).json()).Response;
    const d = await get("DestinyInventoryItemDefinition", h);
    for (const e of d.sockets.socketEntries){
      if (!e.reusablePlugSetHash || !e.singleInitialItemHash) continue;
      const init = await get("DestinyInventoryItemDefinition", e.singleInitialItemHash);
      if (init.itemSubType === 20) return { shaderSet: e.reusablePlugSetHash, hashes: (await get("DestinyPlugSetDefinition", e.reusablePlugSetHash)).reusablePlugItems.map(x => x.plugItemHash) };
    }
    return { shaderSet: 0, hashes: [] };
  }, helm.hash);
  await p.context_.close();
  if (hashes.length > 10){
    DEMO.profilePlugSets = { data: { plugs: { [shaderSet]: hashes.map((h, k) => ({ plugItemHash: h, canInsert: k < 3, enabled: true })) } } };
    const q = await open({ real: true, hash: "#loadouts" });
    await q.fill("#lo-name", "Owned"); await q.click('[data-lo-save="' + TITAN + '"]');
    const qid = (await q.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
    await q.click('[data-lo-edit="' + qid + '"]'); await q.click("#ed-cos");
    await q.waitForSelector('[data-cos-open="' + helmet + ':sh"]:not([disabled])', { timeout: 90000 });
    await q.click('[data-cos-open="' + helmet + ':sh"]');
    const n = await q.locator(".cos-panel .cos-opt").count();
    check("cosmetics: with your unlocks from Bungie, only shaders you own are listed", n >= 2 && n <= 5, n + " options");
    await q.context_.close();
    delete DEMO.profilePlugSets;
  } else check("cosmetics: could read the helmet's shader set from Bungie", false, String(shaderSet));
  // Exotic armor takes any ornament for its slot, but Bungie keeps those
  // unlocks under other sets: owned ornaments still show on the Exotic.
  const r = await open({ real: true, hash: "#gear" });
  await r.fill("#locker-search", "is:exotic is:armor class:titan"); await r.waitForTimeout(400);
  const exoId = await r.$$eval("#buckets .item-tile[data-id]:not([hidden])", t => t.map(x => x.dataset.id)[0]);
  const exo = exoId && allItems.find(i => i.itemInstanceId === exoId);
  const ornList = exo ? await r.evaluate(async h => {
    const get = async (k, x) => (await (await fetch("https://www.bungie.net/Platform/Destiny2/Manifest/" + k + "/" + x + "/", { headers: { "X-API-Key": window.RallyFlagAPI.BUNGIE_API_KEY } })).json()).Response;
    const d = await get("DestinyInventoryItemDefinition", h);
    for (const e of d.sockets.socketEntries){
      if (!e.reusablePlugSetHash || !e.singleInitialItemHash) continue;
      const init = await get("DestinyInventoryItemDefinition", e.singleInitialItemHash);
      if (init.itemSubType === 21) return { set: e.reusablePlugSetHash, hashes: (await get("DestinyPlugSetDefinition", e.reusablePlugSetHash)).reusablePlugItems.map(x => x.plugItemHash).filter(x => x !== e.singleInitialItemHash) };
    }
    return null;
  }, exo.itemHash) : null;
  await r.context_.close();
  if (ornList && ornList.hashes.length > 5){
    const mine = ornList.hashes.slice(-3); // e.g. universal ornaments, unlocked under another set
    DEMO.profilePlugSets = { data: { plugs: { 1: mine.map(h => ({ plugItemHash: h, canInsert: true, enabled: true })) } } };
    const t = await open({ real: true, hash: "#loadouts" });
    await t.fill("#lo-name", "Exotic look"); await t.click('[data-lo-save="' + TITAN + '"]');
    const tid = (await t.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
    // Put the Exotic in its slot of the saved loadout.
    await t.evaluate(([id, b, x]) => { const k = "rallyflag_locker_loadouts:4611686018400000000", l = JSON.parse(localStorage.getItem(k)), lo = l.find(y => y.id === id);
      lo.items = lo.items.filter(y => !b.includes(String(y.id))).concat([x]); localStorage.setItem(k, JSON.stringify(l)); }, [tid, allItems.filter(i => i.bucketHash === exo.bucketHash).map(i => i.itemInstanceId), { id: exo.itemInstanceId, hash: exo.itemHash }]);
    await t.click('[data-lo-edit="' + tid + '"]'); await t.click("#ed-cos");
    const key = exo.bucketHash + ":orn";
    await t.waitForSelector('[data-cos-open="' + key + '"]:not([disabled])', { timeout: 90000 });
    await t.click('[data-cos-open="' + key + '"]');
    const offered = await t.$$eval(".cos-panel [data-cos-set]", o => o.map(x => +x.dataset.cosSet));
    check("cosmetics: an Exotic lists the ornaments you own for its slot, even when Bungie keeps them under another set", mine.every(h => offered.includes(h)) && offered.length < ornList.hashes.length / 4, offered.length + " offered of " + ornList.hashes.length);
    await t.context_.close();
    // An ornament worn on another of your items counts as yours, whatever the plug sets say.
    const wearer = allItems.find(i => i.itemInstanceId && i.itemInstanceId !== exo.itemInstanceId && i.bucketHash === exo.bucketHash);
    const worn = ornList.hashes[0], before = wearer.overrideStyleItemHash;
    DEMO.profilePlugSets = { data: { plugs: {} } };
    wearer.overrideStyleItemHash = worn; // allItems shares DEMO's objects
    const w = await open({ real: true, hash: "#loadouts" });
    await w.fill("#lo-name", "Worn look"); await w.click('[data-lo-save="' + TITAN + '"]');
    const wid = (await w.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
    await w.evaluate(([id, b, x]) => { const k = "rallyflag_locker_loadouts:4611686018400000000", l = JSON.parse(localStorage.getItem(k)), lo = l.find(y => y.id === id);
      lo.items = lo.items.filter(y => !b.includes(String(y.id))).concat([x]); localStorage.setItem(k, JSON.stringify(l)); }, [wid, allItems.filter(i => i.bucketHash === exo.bucketHash).map(i => i.itemInstanceId), { id: exo.itemInstanceId, hash: exo.itemHash }]);
    await w.click('[data-lo-edit="' + wid + '"]'); await w.click("#ed-cos");
    await w.waitForSelector('[data-cos-open="' + key + '"]:not([disabled])', { timeout: 90000 }); await w.click('[data-cos-open="' + key + '"]');
    const offered2 = await w.$$eval(".cos-panel [data-cos-set]", o => o.map(x => +x.dataset.cosSet));
    check("cosmetics: an ornament worn by another of your items is offered on the Exotic", offered2.includes(worn), offered2.length + " offered");
    await w.context_.close();
    if (before === undefined) delete wearer.overrideStyleItemHash; else wearer.overrideStyleItemHash = before;
    delete DEMO.profilePlugSets;
  } else check("cosmetics: sample data has an Exotic armor piece worn with an ornament list", false, String(exoId));
});

// ---------- 6. DIM apply: subclass and mods (mocked Bungie) ----------
await section("DIM apply", async () => {
  // A: what the Titan wears; B: the in-game Beta loadout's gear and mods.
  const opts = { real: true, hash: "#loadouts" };
  const p = await open(opts);
  const snap = async name => { await p.fill("#lo-name", name); await p.click('[data-lo-save="' + TITAN + '"]'); return p.evaluate(n => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:4611686018400000000")).find(x => x.name === n), name); };
  const A = await snap("A");
  await p.click('[data-lo-pick="g-' + TITAN + '-1"]'); await p.click('[data-game-lo="1"][data-to="' + TITAN + '"]'); await idle(p);
  const B = await snap("B");
  const subs = [].concat(DEMO.characterEquipment.data[TITAN].items, DEMO.characterInventories.data[TITAN].items).filter(i => i.bucketHash === SUBCLASS_BUCKET);
  const other = subs.find(s => s.itemHash !== A.subclass.hash);
  const plugs = DEMO.itemComponents.sockets.data[other.itemInstanceId].sockets.map(s => s.plugHash || 0);
  const overrides = {}; plugs.forEach((h, k) => { if (h) overrides[k] = h; });
  overrides[0] = A.subclass.sockets[0]; // a different class ability: one real change
  const fixture = { id: "chk002", name: "Apply check", classType: 0, equipped: A.items.map(x => ({ id: x.id, hash: x.hash })).concat([{ id: "1", hash: other.itemHash, socketOverrides: overrides }]), unequipped: [], parameters: { mods: B.mods } };
  await p.route(RELAY + "**", r => r.fulfill(json(fixture)));
  opts.refuseOnce = (ep, body) => ep === "InsertSocketPlugFree" && body.itemId !== other.itemInstanceId;
  await importAndSave(p, "https://dim.gg/chk002/x");
  p.calls.length = 0;
  await p.click('[data-lo-equip="dim-chk002"][data-to="' + TITAN + '"]'); await idle(p);
  const ins = p.calls.filter(c => c.ep === "InsertSocketPlugFree");
  check("dim apply: equips the loadout's subclass", p.calls.some(c => c.ep === "EquipItem" && c.body.itemId === other.itemInstanceId), JSON.stringify(p.calls.map(c => c.ep)));
  check("dim apply: sets the changed subclass choice only", ins.filter(c => c.body.itemId === other.itemInstanceId).map(c => c.body.plug.socketIndex).join() === "0", JSON.stringify(ins.map(c => c.body.plug.socketIndex)));
  check("dim apply: armor mods go on (after one refusal and a retry)", ins.some(c => c.body.itemId !== other.itemInstanceId) && !opts.refuseOnce);
  if (!(await p.isVisible('[data-lo-pick="r-dim-chk002"][aria-expanded="true"]'))) await p.click('[data-lo-pick="r-dim-chk002"]');
  const st = await status(p);
  check("dim apply: the loadout reads as fully on", /equipped 8 of 8 · subclass set · mods (\d+) of \1/.test(st), st);
  await p.context_.close();
});

// ---------- 6b. Artifact (mocked Bungie) ----------
await section("Artifact", async () => {
  const ARTIFACT_BUCKET = 1506418338;
  const p = await open({ real: true, hash: "#loadouts" });
  await p.fill("#lo-name", "Worn"); await p.click('[data-lo-save="' + TITAN + '"]');
  const A = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:4611686018400000000")).find(x => x.name === "Worn"));
  const worn = DEMO.characterEquipment.data[TITAN].items.find(i => i.bucketHash === ARTIFACT_BUCKET);
  check("artifact: saving keeps the worn artifact and its perks", A.artifact && A.artifact.hash === worn.itemHash && Object.keys(A.artifact.sockets).length >= 5, JSON.stringify(A.artifact));
  // A DIM link with the other artifact (carried, not worn), its first two
  // perks swapped: both sockets must be emptied first, then set.
  const spare = DEMO.characterInventories.data[TITAN].items.find(i => i.bucketHash === ARTIFACT_BUCKET);
  const plugs = DEMO.itemComponents.sockets.data[spare.itemInstanceId].sockets.map(x => x.plugHash || 0);
  const want = { 0: plugs[1], 1: plugs[0], 2: plugs[2] };
  const fixture = { id: "chk003", name: "Artifact check", classType: 0, equipped: A.items.concat([{ id: "5", hash: spare.itemHash, socketOverrides: want }]), unequipped: [], parameters: { mods: [] } };
  await p.route(RELAY + "**", r => r.fulfill(json(fixture)));
  await importAndSave(p, "https://dim.gg/chk003/x");
  p.calls.length = 0;
  await p.click('[data-lo-equip="dim-chk003"][data-to="' + TITAN + '"]'); await idle(p);
  const onSpare = p.calls.filter(c => c.ep === "InsertSocketPlugFree" && c.body.itemId === spare.itemInstanceId).map(c => c.body.plug.socketIndex + ":" + c.body.plug.plugItemHash);
  check("artifact: the loadout's artifact is equipped", p.calls.some(c => c.ep === "EquipItem" && c.body.itemId === spare.itemInstanceId), JSON.stringify(p.calls.map(c => c.ep)));
  check("artifact: swapped perks are emptied first, then set (socket 2 untouched)",
    onSpare.join() === ["0:1235188590", "1:1235188590", "0:" + plugs[1], "1:" + plugs[0]].join(), onSpare.join());
  if (!(await p.isVisible('[data-lo-pick="r-dim-chk003"][aria-expanded="true"]'))) await p.click('[data-lo-pick="r-dim-chk003"]');
  check("artifact: the loadout reads as artifact set", /artifact set/.test(await status(p)) && /Slayer Baron|Artifact/.test(await p.textContent("#view-loadouts .lo-detail:not([hidden])")), await status(p));
  // The saved loadout brings the original artifact back, with no perk changes.
  const id = await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:4611686018400000000")).find(x => x.name === "Worn").id);
  p.calls.length = 0;
  await p.click('[data-lo-pick="r-' + id + '"]'); await p.click('[data-lo-equip="' + id + '"][data-to="' + TITAN + '"]'); await idle(p);
  check("artifact: a saved loadout puts its own artifact back", p.calls.some(c => c.ep === "EquipItem" && c.body.itemId === worn.itemInstanceId) && !p.calls.some(c => c.ep === "InsertSocketPlugFree" && c.body.itemId === worn.itemInstanceId), JSON.stringify(p.calls.map(c => c.ep + (c.body.itemId ? ":" + c.body.itemId.slice(-3) : ""))));
  check("artifact: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- 7. Sync between two devices ----------
await section("Sync", async () => {
  const env = { DB: fakeD1() };
  const A = await open({ real: true, env, hash: "#loadouts" });
  await A.fill("#lo-name", "Synced"); await A.click('[data-lo-save="' + TITAN + '"]'); await A.waitForTimeout(2000);
  const item = DEMO.characterInventories.data[TITAN].items.find(i => i.itemInstanceId && i.bucketHash !== SUBCLASS_BUCKET && i.bucketHash !== 215593132).itemInstanceId;
  await A.click("#tab-gear"); await A.click('#buckets .item-tile[data-id="' + item + '"]'); await A.click('#item-dialog [data-tag="favorite"]'); await A.click('#item-dialog [data-use="pvp"]'); await A.keyboard.press("Escape"); await A.waitForTimeout(2000);
  check("sync: saves reach the service", env.DB.rows.has(MEMBER) && /Synced/.test(env.DB.rows.get(MEMBER).data));
  const B = await open({ real: true, env, hash: "#loadouts" });
  check("sync: a fresh browser gets the loadout", /Synced/.test(await B.textContent("#view-loadouts")));
  check("sync: and the tag", await B.evaluate(id => /tag-favorite/.test(document.querySelector('#buckets .item-tile[data-id="' + id + '"]').className), item));
  const wishWeapon = DEMO.characterInventories.data[TITAN].items.find(i => DEMO.itemComponents.reusablePlugs.data[i.itemInstanceId] && [1498876634, 2465295065, 953998645].includes(i.bucketHash)).itemInstanceId;
  await A.click('#buckets .item-tile[data-id="' + wishWeapon + '"]');
  const wTrait = await A.$$eval("#item-dialog .perk-col", cs => cs.map(c => c.querySelector(".perk-dot.sel").getAttribute("title")).slice(-2)[0]);
  await A.click("#wish-add"); await A.waitForSelector(".wish-col", { timeout: 30000 }); await A.click('[data-wish-perk="' + wTrait + '"]'); await A.click("#wish-save"); await A.keyboard.press("Escape"); await A.waitForTimeout(2000);
  await comeBack(B);
  check("sync: wish lists reach the other device", await B.evaluate(id => /matches your wish list/.test(document.querySelector('#buckets .item-tile[data-id="' + id + '"]').getAttribute("aria-label")), wishWeapon));
  check("sync: and the PvP mark", await B.evaluate(id => /for PvP/.test(document.querySelector('#buckets .item-tile[data-id="' + id + '"]').getAttribute("aria-label")), item));
  await A.click("#tab-gear"); await A.click('#buckets .item-tile[data-id="' + item + '"]'); await A.fill("#item-note", "synced note"); await A.click("#note-form [type=submit]"); await A.keyboard.press("Escape"); await A.waitForTimeout(2000);
  await comeBack(B);
  check("sync: notes reach the other device", await B.evaluate(id => /note: synced note/.test(document.querySelector('#buckets .item-tile[data-id="' + id + '"]').getAttribute("aria-label")), item));
  // Both change at once: B deletes the loadout, A saves another.
  await B.click('[data-lo-pick^="r-"]'); const del = B.locator("[data-lo-del]").first(); await del.click(); await B.waitForTimeout(2000);
  await A.click("#tab-loadouts"); await A.fill("#lo-name", "Second"); await A.click('[data-lo-save="' + TITAN + '"]'); await A.waitForTimeout(2200);
  const names = p => p.evaluate(() => [...document.querySelectorAll('[data-lo-pick^="r-"]')].map(x => x.textContent.trim().replace(/\s*\(.*$/, "")).sort().join());
  await comeBack(B);
  check("sync: a delete on one device and a save on the other both land", await names(A) === "Second" && await names(B) === "Second", (await names(A)) + " / " + (await names(B)));
  const secondId = (await A.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
  if (!(await A.isVisible('[data-lo-rename="' + secondId + '"]'))) await A.click('[data-lo-pick="r-' + secondId + '"]');
  await A.click('[data-lo-rename="' + secondId + '"]'); await A.fill("#lo-rename-input", "Renamed"); await A.keyboard.press("Enter"); await A.waitForTimeout(2000);
  await comeBack(B);
  check("sync: a rename reaches the other device", await names(B) === "Renamed", await names(B));
  await A.click("#lo-erase"); await A.click("#lo-erase"); await A.waitForTimeout(800);
  await comeBack(B);
  check("sync: Delete my saved loadouts and tags clears every device", !env.DB.rows.size && await names(B) === "" && await B.evaluate(id => !/tag-/.test(document.querySelector('#buckets .item-tile[data-id="' + id + '"]').className), item));
  check("sync: no script errors", !A.errors.length && !B.errors.length, A.errors.concat(B.errors).join("; "));
  await A.context_.close(); await B.context_.close();
});

// ---------- 7b. Share links ----------
await section("Share links", async () => {
  const env = { DB: fakeD1() };
  const A = await open({ real: true, env, hash: "#loadouts" });
  await A.context_.grantPermissions(["clipboard-read", "clipboard-write"]);
  await A.fill("#lo-name", "Raid share"); await A.click('[data-lo-save="' + TITAN + '"]');
  const loId = (await A.getAttribute('[data-lo-pick^="r-"]', "data-lo-pick")).slice(2);
  await A.click('[data-lo-share="' + loId + '"]'); await A.waitForSelector("#lo-share-url");
  const url = await A.inputValue("#lo-share-url");
  check("share links: Share makes a rallyflag link and copies it", /locker\.html\?share=[a-z0-9]{8}$/.test(url) && url.startsWith(BASE) && await A.evaluate(() => navigator.clipboard.readText()) === url && /Link copied/.test(await toastText(A)), url);
  await shot(A, "share-box");
  await A.waitForTimeout(800);
  const shared = await A.evaluate(async u => (await fetch(u)).json(), SYNC + "share/" + url.split("share=")[1]);
  check("share links: the shared copy carries no shaders or ornaments", shared && JSON.stringify(shared).includes("Raid share") && Object.keys(shared.cosmetics || {}).length === 0, JSON.stringify(shared).slice(0, 200));
  check("share links: Delete my share links shows with the count", /made 1 share link\./.test(await A.textContent("#view-loadouts")) && await A.isVisible("#lo-shares-del"));
  // Signed out: a preview with names, and a sign-in that comes back here.
  const C = await open({ signedOut: true, env, url });
  await C.waitForSelector(".share-items li", { timeout: 30000 }); await C.waitForTimeout(500);
  const names = await C.$$eval(".share-items b", b => b.map(x => x.textContent));
  check("share links: signed out, the link shows what's in it", /Raid share/.test(await C.textContent(".share-title")) && names.length >= 8 && names.every(n => n && n !== "Item") && /Sign in to import/.test(await C.textContent("#locker-status")), names.join(", "));
  check("share links: the preview has no script errors", !C.errors.length, C.errors.join("; "));
  let v = await axe(C); check("share links: the preview passes axe", !v.length, v.join(", "));
  await shot(C, "share-preview-1280");
  await C.setViewportSize({ width: 390, height: 844 }); await C.waitForTimeout(300);
  v = await axe(C); check("share links: the preview passes axe on a phone", !v.length && await C.evaluate(() => document.documentElement.scrollWidth <= innerWidth), v.join(", "));
  await shot(C, "share-preview-390");
  await C.context_.close();
  // Signed in: Choose your copies first, then it's saved as your own.
  const B = await open({ real: true, env, url });
  check("share links: signed in, the link opens Choose your copies", await B.isVisible("#lo-h-review") && /Someone shared this loadout/.test(await B.textContent(".lo-review")) && await B.locator(".pick-slot").count() === 8 && !/share=/.test(await B.evaluate(() => location.search)));
  await B.click("#lo-review-save");
  const got = await B.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_locker_loadouts:4611686018400000000")).find(x => x.id.startsWith("share-")));
  check("share links: saving keeps your own copies", got && got.name === "Raid share" && got.items.length === 8 && got.items.every(x => x.id) && /From a share link/.test(await B.textContent("#view-loadouts")), JSON.stringify(got && got.items.slice(0, 2)));
  // The note says what deleting means; Escape keeps them.
  await A.click("#lo-shares-del");
  const note = await A.textContent(".lo-confirm");
  check("share links: deleting asks first and says what it means", await A.evaluate(() => document.activeElement.id === "lo-h-shares") && await A.locator(".lo-confirm li").count() === 4 &&
    /stops working, for everyone/.test(note) && /already imported .* stay in their Locker/.test(note) && /saved loadouts, tags and in-game loadouts aren't touched/.test(note) && /can't be undone/.test(note), note);
  v = await axe(A); check("share links: the share box and delete note pass axe", !v.length, v.join(", "));
  await shot(A, "share-confirm");
  await A.keyboard.press("Escape");
  check("share links: Escape keeps them", env.DB.shares.size === 1 && !(await A.locator(".lo-confirm").count()) && await A.evaluate(() => document.activeElement.id === "lo-shares-del"));
  await A.click("#lo-shares-del"); await A.click("#lo-shares-go"); await A.waitForTimeout(600);
  check("share links: Delete removes them; your loadouts stay", env.DB.shares.size === 0 && /Deleted 1 share link/.test(await toastText(A)) && await A.locator('[data-lo-pick="r-' + loId + '"]').count() === 1 && !(await A.locator("#lo-shares-del").count()));
  const D = await open({ signedOut: true, env, url });
  await D.waitForFunction(() => /deleted/.test(document.getElementById("locker-status").textContent), null, { timeout: 15000 });
  check("share links: a deleted link says so", true);
  await D.context_.close();
  check("share links: no script errors", !A.errors.length && !B.errors.length, A.errors.concat(B.errors).join("; "));
  await A.context_.close(); await B.context_.close();
});

// ---------- Design check (2026-10-28) ----------
await section("Design", async () => {
  const p = await open();
  const head = () => p.evaluate(() => document.getElementById("locker-head").classList.contains("stuck"));
  const atTop = await head(); await p.evaluate(() => scrollTo(0, 1200)); await p.waitForTimeout(300);
  check("design: the pinned bar is solid only once pinned", !atTop && await head());
  await p.evaluate(() => scrollTo(0, 0));
  check("design: count, Sort, Table and the actions share one row on desktop", await p.evaluate(() => new Set([...document.querySelectorAll(".chip-meta > *:not([hidden]), .chip-actions > *:not([hidden])")].map(e => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2))).size <= 2 &&
    [...document.querySelectorAll(".chip-actions .fold-all:not([hidden])")].every(b => getComputedStyle(b).textTransform === "none" && parseFloat(getComputedStyle(b).borderTopWidth) === 1)));
  // Compare skips a group of one.
  await p.locator("#buckets .item-tile[data-id]").first().click(); await p.click("#open-compare"); await p.waitForTimeout(400);
  check("design: Compare opens on a group with two or more", await p.evaluate(() => { const on = document.querySelector('#item-dialog [aria-pressed="true"]'); return !!on && +(on.textContent.match(/\((\d+)\)/) || [, 0])[1] >= 2; }));
  await p.keyboard.press("Escape"); await p.waitForTimeout(400);
  await p.click("#tab-loadouts");
  check("design: Max Power is one card per character, all the same height", await p.evaluate(() => { const c = [...document.querySelectorAll(".max-card")]; return c.length === 3 && new Set(c.map(x => Math.round(x.getBoundingClientRect().height))).size === 1; }));
  let v = await axe(p); check("design: Loadouts passes axe", !v.length, v.join(", "));
  await p.click("#tab-builder");
  check("design: Builder lists one stat a row beside the results", await p.evaluate(() => { const m = [...document.querySelectorAll(".opt-min")]; const side = document.querySelector(".ab-side").getBoundingClientRect(), main = document.querySelector(".ab-main").getBoundingClientRect();
    return m.length === 6 && new Set(m.map(x => Math.round(x.getBoundingClientRect().top))).size === 6 && main.left >= side.right; }));
  v = await axe(p); check("design: Builder passes axe", !v.length, v.join(", "));
  check("design: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- Lore (Locker popup) ----------
await section("Lore", async () => {
  const p = await open();
  await p.locator("#buckets .item-tile[data-id]").first().click(); await p.waitForTimeout(500);
  check("lore: the popup has a closed Lore section", await p.locator("#item-lore").count() === 1 && !(await p.getAttribute("#item-lore", "open")));
  await p.click("#item-lore summary");
  await p.waitForFunction(() => document.querySelector("#item-lore .lore-text").dataset.done, null, { timeout: 30000 }).catch(() => {});
  check("lore: opening it loads Bungie's lore (another version's when this one has none)", (await p.locator("#item-lore .lore-text p").count()) > 2, (await p.textContent("#item-lore")).slice(0, 80));
  const v = await axe(p); check("lore: passes axe", !v.length, v.join(", "));
  check("lore: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- Your clears on the guide pages ----------
await section("Your clears", async () => {
  // Signed out: nothing extra on the page, nothing loaded.
  const out = await open({ url: BASE + "raid-vault-of-glass.html", ready: "#content" });
  check("your clears: signed out, guides show nothing extra", !(await out.locator(".your-clears").count()) && !(await out.evaluate(() => !!window.RaidActivities)));
  await out.context_.close();
  // Signed in: two characters' Vault of Glass clears added up (Normal + Master).
  // Starts on a page without the Home page's Twitch player (its iframe throws in headless Chrome).
  const p = await open({ real: true, url: BASE + "faq.html", ready: "#site-nav" });
  const ok = r => ({ status: 200, contentType: "application/json", body: JSON.stringify({ ErrorCode: 1, Response: r }) });
  let aggCalls = 0;
  await p.context_.route(new RegExp("/Account/" + MEMBER + "/Stats/\\?groups=1"), r => r.fulfill(ok({ characters: [{ characterId: "11", deleted: false }, { characterId: "12", deleted: true }] })));
  await p.context_.route(/\/Character\/(11|12)\/Stats\/AggregateActivityStats\//, r => { aggCalls++; const c = r.request().url().match(/Character\/(\d+)\//)[1];
    const v = (n, f, t) => ({ activityCompletions: { basic: { value: n } }, fastestCompletionMsForActivity: { basic: { value: f } }, activitySecondsPlayed: { basic: { value: t } } });
    r.fulfill(ok({ activities: c === "11" ? [{ activityHash: 3711931140, values: v(5, 2400000, 18000) }, { activityHash: 1681562271, values: v(2, 3000000, 9000) }] : [{ activityHash: 3711931140, values: v(3, 2100000, 12000) }] })); });
  // Seal progress: Fatebreaker (Vault of Glass) 12 of 20.
  await p.context_.route(/\/Profile\/\d+\/\?components=700$/, r => r.fulfill(ok({ profilePresentationNodes: { data: { nodes: { 3734352323: { progressValue: 12, completionValue: 20 } } } } })));
  await p.goto(BASE + "raid-vault-of-glass.html"); await p.waitForSelector(".your-clears .yc-n", { timeout: 20000 }).catch(() => {});
  const line = (await p.textContent(".your-clears")) || "";
  check("your clears: signed in, the guide shows your clears, fastest, time and versions", /Your clears:\s*10/.test(line) && /fastest 35:00/.test(line) && /10h 50m played/.test(line) && /Normal 8 · Master 2/.test(line), line);
  check("your clears: the raid's seal shows with its progress, linking to Seals & Triumphs", /Fatebreaker\s*12 of 20 triumphs/.test(await p.textContent(".your-clears .yc-seal")) && await p.getAttribute(".your-clears .yc-seal", "href") === "seals.html?p=3-" + MEMBER);
  check("your clears: it links to your full report", await p.locator('.your-clears a[href="report.html?p=3-' + MEMBER + '"]').count() === 1);
  const before = aggCalls;
  await p.goto(BASE + "dungeon-prophecy.html"); await p.waitForSelector(".your-clears .yc-line");
  await p.waitForTimeout(800);
  check("your clears: another guide reuses the numbers (no new requests) and says none yet", aggCalls === before && /none yet/.test(await p.textContent(".your-clears")));
  const v = await axe(p); check("your clears: passes axe", !v.length, v.join(", "));
  check("your clears: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- Seals & Triumphs (seals.html) ----------
await section("Seals", async () => {
  // A real public profile (the owner's), so Bungie's live seal definitions are exercised.
  const p = await open({ url: BASE + "seals.html?p=3-4611686018486090875", ready: "#sl-form" });
  await p.waitForSelector("#sl-name", { timeout: 180000 });
  const head = await p.textContent(".sl-player");
  check("seals: the header counts seals done and the triumph score", /\d+ of \d+ seals done/.test(head) && /Triumph score\s*[\d,]+/.test(head), head);
  check("seals: in progress first, as a grid of seal cards with icons", await p.locator(".sl-card").count() > 10 && !(await p.locator(".sl-card.done").count()) && await p.locator(".sl-head img").count() > 10);
  await p.click('[data-filter="all"]');
  const all = await p.locator(".sl-card").count(), doneN = await p.locator(".sl-card.done").count();
  check("seals: All shows current and legacy seals", all > 60 && (await p.locator(".sl-h").allTextContents()).join() === "Seals,Legacy seals", String(all));
  await p.click('[data-filter="done"]');
  check("seals: Done shows only finished seals, with full bars", await p.locator(".sl-card").count() === doneN && await p.$$eval(".sl-card .sl-bar i", b => b.every(x => x.style.width === "100%")));
  await p.click('[data-filter="progress"]');
  const first = p.locator(".sl-head").first(); const sealId = await first.getAttribute("data-seal");
  await first.click();
  check("seals: opening a seal lists its triumphs, focus stays on it", await p.locator(".sl-triumphs li").count() > 2 && await p.getAttribute('[data-seal="' + sealId + '"]', "aria-expanded") === "true" && await p.evaluate(id => document.activeElement.dataset.seal === id, sealId));
  check("seals: links to the same player's raid & dungeon report", await p.locator('.sl-link[href="report.html?p=3-4611686018486090875"]').count() === 1);
  let v = await axe(p); check("seals: passes axe", !v.length, v.join(", "));
  await p.setViewportSize({ width: 390, height: 900 }); await p.waitForTimeout(300);
  check("seals (phone): no sideways scroll", await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  check("seals: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
});

// ---------- Weapon lookup (weapons.html) ----------
await section("Weapon lookup", async () => {
  const p = await open({ real: true, url: BASE + "weapons.html", ready: "#wl-app:not([hidden])" });
  const total = +(await p.textContent("#wl-count")).replace(/\D/g, "");
  check("weapons: every Legendary and Exotic weapon is listed, one per name", total > 900 && await p.locator("#wl-results li").count() === 48, String(total));
  await p.fill("#wl-q", "blast furn"); await p.waitForTimeout(200);
  check("weapons: search narrows by name", (await p.$$eval("#wl-results b", b => b.map(x => x.textContent))).includes("Blast Furnace"));
  await p.selectOption("#wl-rarity", "6");
  check("weapons: filters combine with the search", /^0 weapons/.test(await p.textContent("#wl-count")));
  check("weapons: the search and filters are in the link", /q=blast\+furn/.test(p.url()) && /rarity=6/.test(p.url()), p.url());
  await p.click("#wl-clear");
  check("weapons: Clear resets and returns to the box", await p.inputValue("#wl-q") === "" && await p.inputValue("#wl-rarity") === "" && await p.evaluate(() => document.activeElement.id === "wl-q"));
  await p.fill("#wl-q", "blast furnace"); await p.click("#wl-results a"); await p.waitForSelector(".wl-cols", { timeout: 60000 }); await p.waitForTimeout(800);
  check("weapons: opening one shows its versions, stats with hidden ones, frame and perk columns", /\?w=\d+/.test(p.url()) && await p.locator(".wl-version").count() >= 2 && await p.locator(".wl-hidden").count() >= 3 && await p.locator(".wl-frame").count() === 1 &&
    (await p.$$eval(".wl-col-h", c => c.map(x => x.textContent))).join() === "Barrel,Magazine,Trait,Trait,Origin Trait,Masterwork", p.url());
  check("weapons: our God Roll's five perks are marked, with a link to why", await p.locator(".wl-perk.ours").count() === 5 && await p.locator('.wl-note a[href="god-rolls.html#weapon-blast-furnace"]').count() === 1);
  check("weapons: masterwork offers only this weapon's stats", (await p.$$eval(".wl-col:last-child .wl-perk-name", x => x.map(y => y.textContent))).every(n => ["Stability", "Range", "Handling", "Impact", "Reload Speed"].includes(n)));
  check("weapons: signed in, your copies' perks have a dot and the Locker is linked", await p.locator(".wl-perk.have").count() >= 3 && /You have \d+ cop/.test(await p.textContent("#wl-detail")) && await p.locator('.wl-note a[href^="locker.html?q="]').count() === 1);
  // A Clarity entry for the first trait, in place before any perk loads Clarity.
  const zen = await p.getAttribute(".wl-col:nth-child(3) .wl-perk >> nth=0", "data-plug");
  CLARITY_FIX.version += 10; CLARITY_FIX.perks[zen] = { hash: +zen, name: "Test", descriptions: { en: [{ linesContent: [{ text: "Stacks up to 5 times." }] }] } };
  await p.click(".wl-perk >> nth=2");
  check("weapons: tapping a perk shows what it does", /\S/.test(await p.textContent("#wl-perk-info p")) && await p.getAttribute(".wl-perk >> nth=2", "aria-pressed") === "true");
  await p.click(".wl-perk >> nth=2");
  check("weapons: tapping it again closes it", await p.isHidden("#wl-perk-info") && await p.getAttribute(".wl-perk >> nth=2", "aria-pressed") === "false");
  await p.click(".wl-col:nth-child(3) .wl-perk >> nth=0"); await p.waitForSelector("#wl-perk-info .clarity", { timeout: 30000 }).catch(() => {});
  check("weapons: a perk shows Clarity's notes, credited, with a way to report mistakes", await p.locator('#wl-perk-info .clarity a[href="https://d2clarity.com"]').count() === 1 &&
    await p.locator('#wl-perk-info .clarity a[href="https://d2clarity.com/discord"]').count() === 1 && await p.locator('#wl-clarity a[href="https://url.d2clarity.com/ko-fi"]').count() === 1);
  await p.click("#wl-clarity-on");
  check("weapons: Clarity notes switch off, remembered with the Locker's setting", !(await p.locator("#wl-perk-info .clarity").count()) && await p.evaluate(() => localStorage.getItem("rallyflag_locker_clarity")) === "off" && await p.evaluate(() => document.activeElement.id === "wl-clarity-on"));
  await p.click("#wl-clarity-on");
  let v = await axe(p); check("weapons: a weapon passes axe", !v.length, v.join(", "));
  const other = await p.getAttribute('.wl-version[aria-pressed="false"]', "data-version");
  await p.click('.wl-version[data-version="' + other + '"]');
  // Waits for Bungie's live data for that version, however long it takes.
  await p.waitForFunction(o => location.search.endsWith("?w=" + o) && document.querySelector('.wl-version[data-version="' + o + '"][aria-pressed="true"]'), other, { timeout: 30000 }).catch(() => {});
  check("weapons: switching version updates the page and the link", p.url().endsWith("?w=" + other) && await p.getAttribute('.wl-version[data-version="' + other + '"]', "aria-pressed") === "true");
  await p.goBack(); await p.waitForTimeout(500);
  check("weapons: Back returns to the search as it was", await p.isVisible("#wl-search-view") && await p.inputValue("#wl-q") === "blast furnace");
  v = await axe(p); check("weapons: the search passes axe", !v.length, v.join(", "));
  check("weapons: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  // A shared link opens straight on that version; God Rolls cards link here.
  const q = await open({ url: BASE + "weapons.html?w=52683113", ready: ".wl-cols" });
  check("weapons: ?w= opens that version", await q.textContent("#wl-name") === "Blast Furnace" && /our pick/.test(await q.textContent('.wl-version[aria-pressed="true"]')));
  await q.click(".wl-lore summary"); await q.waitForFunction(() => document.querySelector(".wl-lore .lore-text").dataset.done, null, { timeout: 30000 }).catch(() => {});
  check("weapons: a weapon's lore opens on request", /Forged in the hottest fires|Blast Furnace/.test(await q.textContent(".wl-lore .lore-text")));
  await q.goto(BASE + "god-rolls.html"); await q.waitForSelector(".weapon-card");
  check("weapons: God Rolls cards link to every perk", await q.locator('#weapon-blast-furnace a[href="weapons.html?w=52683113"]').count() === 1);
  await q.context_.close();
});

// ---------- Raid & Dungeon Report (report.html) ----------
await section("Report", async () => {
  // Bungie's public stats, answered here: one player, two characters (one deleted).
  const P = "4611686018400000999", C1 = "2305843009300000001", C2 = "2305843009300000002";
  const vals = (clears, fastest, secs) => ({ activityCompletions: { basic: { value: clears } }, fastestCompletionMsForActivity: { basic: { value: fastest } }, activitySecondsPlayed: { basic: { value: secs } }, activityKills: { basic: { value: 10 } }, activityDeaths: { basic: { value: 1 } } });
  const AGG = {
    [C1]: [{ activityHash: 3711931140, values: vals(5, 2400000, 18000) }, { activityHash: 1681562271, values: vals(2, 3000000, 9000) }, { activityHash: 960175301, values: vals(1, 5400000, 6000) }],
    [C2]: [{ activityHash: 3711931140, values: vals(3, 2100000, 12000) }, { activityHash: 1077850348, values: vals(4, 1500000, 7200) }]
  };
  const ok = r => ({ status: 200, contentType: "application/json", body: JSON.stringify({ ErrorCode: 1, Response: r }) });
  // Starts on the report itself (it calls nothing until a lookup), so the routes below are in place in time.
  const p = await open({ url: BASE + "report.html", ready: "#rr-form" });
  const ctx = p.context_;
  await ctx.route(/\/User\/Search\/GlobalName\/0\//, r => r.fulfill(ok({ searchResults: [{ bungieGlobalDisplayName: "Testguard", bungieGlobalDisplayNameCode: 42, destinyMemberships: [{ membershipType: 3, membershipId: P, crossSaveOverride: 0 }] }] })));
  await ctx.route(/SearchDestinyPlayerByBungieName/, r => { const b = JSON.parse(r.request().postData()); r.fulfill(ok(b.displayNameCode === 42 ? [{ membershipType: 3, membershipId: P, crossSaveOverride: 0 }] : [])); });
  // Solo flawless triumphs: Prophecy's earned on a character (the run reports alone wouldn't show it).
  await ctx.route(new RegExp("/Profile/" + P + "/\\?components=900$"), r => r.fulfill(ok({ profileRecords: { data: { records: {} } }, characterRecords: { data: { [C1]: { records: { 3191784400: { state: 67 }, 781401026: { state: 67 }, 1287928420: { state: 67 }, 4184277958: { state: 6 } } } } } })));
  await ctx.route(new RegExp("/Profile/" + P + "/\\?components=100,200"), r => r.fulfill(ok({ profile: { data: { userInfo: { bungieGlobalDisplayName: "Testguard", bungieGlobalDisplayNameCode: 42 } } },
    characters: { data: { [C1]: { characterId: C1, classType: 0, light: 2010, dateLastPlayed: "2026-10-30T00:00:00Z" } } } })));
  await ctx.route(new RegExp("/Account/" + P + "/Stats/\\?groups=1"), r => r.fulfill(ok({ characters: [{ characterId: C1, deleted: false }, { characterId: C2, deleted: true }] })));
  await ctx.route(/\/Character\/(\d+)\/Stats\/AggregateActivityStats\//, r => r.fulfill(ok({ activities: AGG[r.request().url().match(/Character\/(\d+)\//)[1]] || [] })));
  // Run history and carnage reports for the badges. VoG: a fresh solo flawless
  // run on day two (Week One: raid.report gives VoG no Contest badge); Prophecy: a duo with a death, a full
  // fireteam flawless, a checkpoint solo (no badge) and a deathy six-player
  // run (not even fetched).
  // Timing badges, by dungeon.report's rules (raid-releases.js), none needing a carnage report:
  // Equilibrium (13 Dec 2025 17:00 UTC) Normal 6h in: Day One (Contest needs the Contest version).
  // Sundered Doctrine Normal 30h in: Week One by date, but its Contest triumph (Unsundered) is
  // earned, and Contest comes first in its list. Vesper's Host's Contest version 20h in: Contest
  // Day One. Duality started 23h in but ended 25h in (2h run): Week One (the end counts).
  const EQ = 2727361621, SD = 3834447244, VH_CONTEST = 1915770060, DUALITY = 2823159265;
  const run = (id, hash, period, players, deaths, secs = 0, kills = 10) => ({ period, activityDetails: { referenceId: hash, directorActivityHash: hash, instanceId: id, mode: 4 },
    values: { completed: { basic: { value: 1 } }, completionReason: { basic: { value: 0 } }, playerCount: { basic: { value: players } }, deaths: { basic: { value: deaths } }, activityDurationSeconds: { basic: { value: secs } },
      kills: { basic: { value: kills } }, assists: { basic: { value: 0 } } } });
  // VoG: the solo flawless 901 took 30:00; a faster 20:00 run (913) started from a checkpoint and a 40:00
  // one (915) is too, so Fastest (full clears only) is 30:00 and Average (the middle of runs at least that
  // long, as raid.report) 40:00: the quick checkpoint run is left out. Warlord's Ruin: a day-one clear with
  // no kills and no assists (914) doesn't count, as dungeon.report.
  // Plus an Epic Desert Perpetual clear after its first weekly reset: no timing badge.
  const HIST = { [C1 + ":4"]: [run("901", 3711931140, "2021-05-23T20:00:00Z", 1, 0, 1800), run("908", 3817322389, "2025-10-01T00:00:00Z", 6, 1), run("913", 3711931140, "2021-06-23T20:00:00Z", 6, 2, 1200), run("915", 3711931140, "2021-07-23T20:00:00Z", 6, 2, 2400)],
    [C2 + ":82"]: [run("902", 1077850348, "2024-01-01T00:00:00Z", 2, 1, 2400), run("903", 1077850348, "2024-02-01T00:00:00Z", 3, 0), run("904", 1077850348, "2024-03-01T00:00:00Z", 1, 0), run("905", 1077850348, "2024-04-01T00:00:00Z", 6, 4)],
    [C1 + ":82"]: [run("906", 1077850348, "2024-05-01T00:00:00Z", 2, 0), run("907", 1077850348, "2024-06-01T00:00:00Z", 3, 2), run("909", EQ, "2025-12-13T23:00:00Z", 6, 2), run("910", SD, "2025-02-08T23:00:00Z", 6, 2),
      run("911", VH_CONTEST, "2024-10-12T13:00:00Z", 6, 2), run("912", DUALITY, "2022-05-28T16:00:00Z", 6, 2, 7200),
      run("914", 2004855007, "2023-12-01T20:00:00Z", 3, 0, 3600, 0),
      // A fresh Duality duo: not a low-man (d2lowman.report: dungeons solo only), so no Duo badge.
      run("924", DUALITY, "2023-01-01T20:00:00Z", 2, 1, 7300),
      // d2lowman.report's rules (HANDOFF item 139): a four-player Salvation's Edge is a low-man (Quad); a 2021 Garden duo whose
      // report says "not from the beginning" but phase 0 counts (Bungie only filled that flag in from mid-2022); a Crota trio whose
      // report has five entries (two players switched characters) is a trio.
      run("920", 940375169, "2025-03-01T20:00:00Z", 4, 1, 7200), run("923", 940375169, "2025-04-01T20:00:00Z", 4, 2, 7300), run("921", 1042180643, "2021-09-05T02:00:00Z", 2, 1, 6700), run("922", 4179289725, "2023-09-29T13:00:00Z", 5, 2, 5900)] };
  const entry = (m, d) => ({ player: { destinyUserInfo: { membershipId: m, membershipType: 3 } }, values: { deaths: { basic: { value: d } }, completed: { basic: { value: 1 } } } });
  const PGCR = { 901: { activityWasStartedFromBeginning: true, entries: [entry(P, 0)] }, 902: { startingPhaseIndex: 0, entries: [entry(P, 1), entry("2", 0)] },
    903: { startingPhaseIndex: 0, entries: [entry(P, 0), entry("2", 0), entry("3", 0), entry("4", 0), entry("5", 0), entry("6", 0)] }, 904: { startingPhaseIndex: 2, entries: [entry(P, 0)] },
    // From a checkpoint but at phase 0 (seen on a real Root of Nightmares run): not flawless.
    906: { activityWasStartedFromBeginning: false, startingPhaseIndex: 0, entries: [entry(P, 0), entry("2", 0)] },
    907: { startingPhaseIndex: 0, entries: [entry(P, 1), entry("8", 1), entry("9", 0)] },
    // Equilibrium with every feat on (dungeon.report's All Feats; its triumph above is unearned).
    912: { activityWasStartedFromBeginning: true, entries: [entry(P, 2)] }, 924: { activityWasStartedFromBeginning: true, entries: [entry(P, 1), entry("8", 0)] }, 913: { activityWasStartedFromBeginning: false, entries: [entry(P, 2)] }, 915: { activityWasStartedFromBeginning: false, entries: [entry(P, 2)] },
    920: { activityWasStartedFromBeginning: true, startingPhaseIndex: 0, entries: [entry(P, 1), entry("2", 0), entry("3", 0), entry("4", 0)] },
    923: { activityWasStartedFromBeginning: true, startingPhaseIndex: 0, entries: [entry(P, 2), entry("2", 0), entry("3", 0), entry("4", 0)] },
    921: { activityWasStartedFromBeginning: false, startingPhaseIndex: 0, entries: [entry(P, 1), entry("2", 0)] },
    922: { activityWasStartedFromBeginning: true, startingPhaseIndex: 0, entries: [entry(P, 1), entry("2", 0), entry("3", 0), entry("2", 1), entry("3", 0)] },
    909: { activityWasStartedFromBeginning: true, selectedSkullHashes: [525411852, 251257575, 2392637702, 991354116, 2673088233, 790421403], entries: [entry(P, 1)] } };
  for (const id in PGCR) PGCR[id].period = { 901: "2021-05-23T20:00:00Z", 902: "2024-01-01T00:00:00Z", 903: "2024-02-01T00:00:00Z", 904: "2024-03-01T00:00:00Z", 906: "2024-05-01T00:00:00Z", 907: "2024-06-01T00:00:00Z", 920: "2025-03-01T20:00:00Z", 923: "2025-04-01T20:00:00Z", 921: "2021-09-05T02:00:00Z", 922: "2023-09-29T13:00:00Z" }[id];
  // Sherpas: teammates' own histories (one character each, "77" + their id). 2's first
  // Prophecy is 902 and 3's is 903 (both with this player); 4 and 9 cleared it earlier
  // elsewhere; 8's first is 907. So Prophecy: 3 sherpas.
  const mate = (id, first) => [run(first, 1077850348, { 902: "2024-01-01T00:00:00Z", 903: "2024-02-01T00:00:00Z", 907: "2024-06-01T00:00:00Z", 800: "2023-01-01T00:00:00Z" }[first], 3, 0)];
  Object.assign(HIST, { ["772:82"]: mate("2", "902"), ["773:82"]: mate("3", "903"), ["774:82"]: mate("4", "800"), ["778:82"]: mate("8", "907"), ["779:82"]: mate("9", "800") });
  await ctx.route(/\/Account\/(\d)\/Stats\/\?groups=1/, r => r.fulfill(ok({ characters: [{ characterId: "77" + r.request().url().match(/Account\/(\d)\/Stats/)[1], deleted: false }] })));
  const pgcrCalls = [];
  await ctx.route(/\/Character\/(\d+)\/Stats\/Activities\/\?mode=(\d+)/, r => { const [, c, mode] = r.request().url().match(/Character\/(\d+)\/Stats\/Activities\/\?mode=(\d+)/); r.fulfill(ok({ activities: HIST[c + ":" + mode] || [] })); });
  await ctx.route(/stats\.bungie\.net\/Platform\/Destiny2\/Stats\/PostGameCarnageReport\/(\d+)\//, r => { const id = r.request().url().match(/PostGameCarnageReport\/(\d+)\//)[1]; pgcrCalls.push(id); r.fulfill(ok(PGCR[id])); });
  await p.fill("#rr-q", "Testg"); await p.waitForSelector("#rr-suggest button");
  check("report: typing a name suggests players, with their 4-digit codes", (await p.textContent("#rr-suggest")) === "Testguard#0042");
  await p.fill("#rr-q", "Nobody#1"); await p.click("#rr-form [type=submit]"); await p.waitForTimeout(400);
  check("report: an unknown name says so", /No Destiny player called Nobody#1/.test(await p.textContent("#rr-out")));
  await p.fill("#rr-q", "Testguard#42"); await p.click("#rr-form [type=submit]"); await p.waitForSelector("#rr-name");
  check("report: a lookup adds every character, deleted ones too (retired raids count toward raid clears)", /\?p=3-4611686018400000999$/.test(p.url()) && await p.textContent("#rr-name") === "Testguard#0042" &&
    /Raid clears11\s*Dungeon clears4/.test((await p.textContent(".rr-totals")).replace(/\s+/g, " ").replace(/ (?=\d)/g, "")) && /1 deleted/.test(await p.textContent(".rr-chars")), await p.textContent(".rr-totals"));
  const vog = p.locator('.rr-card:has(a[href="raid-vault-of-glass.html"])');
  check("report: a raid card has clears, fastest, time and versions", (await vog.locator(".rr-clears b").textContent()) === "10" && /Fastest\s*(35|30):00/.test(await vog.textContent()) && /Time played\s*10h 50m/.test(await vog.textContent()) && /Normal 8 · Master 2/.test(await vog.textContent()));
  check("report: every guide has a card in the guides' art style, uncleared ones greyed", await p.locator(".rr-card").count() === 22 && await p.locator(".rr-card .art-thumb").count() === 22 && await p.locator(".rr-card.none").count() === 20);
  await p.waitForFunction(() => /^Badges from/.test(document.getElementById("rr-progress").textContent), null, { timeout: 30000 });
  const badgesOf = slug => p.$$eval('[data-badges="' + slug + '"] .rr-badge', b => b.map(x => x.textContent).join(", "));
  check("report: badges: a fresh solo flawless on day two is Flawless Solo (raid.report's wording) and Week One (VoG has no Contest badge)", await badgesOf("vault-of-glass") === "Flawless Solo, Week One", await badgesOf("vault-of-glass"));
  check("report: badges: a Normal dungeon clear in its first 24h is Day One, not Contest; every Equilibrium feat on is All Feats", await badgesOf("equilibrium") === "All Feats, Day One", await badgesOf("equilibrium"));
  check("report: badges: Pantheon's all-feats triumph is All Feats", await badgesOf("pantheon") === "All Feats", await badgesOf("pantheon"));
  check("report: badges: an earned Contest triumph is Contest (one timing badge only)", await badgesOf("sundered-doctrine") === "Contest", await badgesOf("sundered-doctrine"));
  check("report: badges: a Contest version clear in its first 24h is Contest Day One", await badgesOf("vespers-host") === "Contest Day One", await badgesOf("vespers-host"));
  check("report: badges: a run that ends after 24h isn't Day One; a dungeon duo isn't a low-man (no Duo)", await badgesOf("duality") === "Week One", await badgesOf("duality"));
  check("report: badges: a dungeon clear with no kills and no assists doesn't count", await badgesOf("warlords-ruin") === "", await badgesOf("warlords-ruin"));
  check("report: Fastest is the fastest full clear and Average the middle clear time, each linking to the run on raid.report", await vog.locator('[data-fastest] a').getAttribute("href") === "https://raid.report/pgcr/901" &&
    /^30:00/.test(await vog.locator("[data-fastest]").textContent()) && /^40:00/.test(await vog.locator("[data-average] dd").textContent()) && await vog.locator('[data-average] a').getAttribute("href") === "https://raid.report/pgcr/915", await vog.locator(".rr-meta").textContent());
  check("report: dungeon runs link to dungeon.report", await p.locator('[data-fastest="prophecy"] a').getAttribute("href") === "https://dungeon.report/pgcr/902");
  check("report: badges: a clear after the first weekly reset gets no timing badge", await badgesOf("the-desert-perpetual") === "", await badgesOf("the-desert-perpetual"));
  check("report: badges: an earned solo flawless triumph shows Solo Flawless (and covers Duo and Flawless)", await badgesOf("prophecy") === "Solo Flawless", await badgesOf("prophecy"));
  check("report: badges: a four-player Salvation's Edge from the start is Quad (d2lowman.report's low-man), with how many runs (×2, read as 2 clears)", await badgesOf("salvations-edge") === "Quad ×2 (2 clears)", await badgesOf("salvations-edge"));
  check("report: badges: a pre-2022 run at phase 0 counts as from the beginning (Bungie's flag came later): Duo", await badgesOf("garden-of-salvation") === "Duo", await badgesOf("garden-of-salvation"));
  check("report: badges: players are counted, not report entries (a character switch is still a trio)", await badgesOf("crotas-end") === "Trio", await badgesOf("crotas-end"));
  // (907, three entries in a dungeon, is fetched: two entries' margin for character switches; it earns nothing.)
  check("report: badges: carnage reports only for runs that could count", pgcrCalls.sort().join() === "901,902,903,904,906,907,909,912,913,915,920,921,922,923,924", pgcrCalls.join());
  await p.click("#rr-sherpa-go");
  await p.waitForFunction(() => /sherpas? across/.test(document.getElementById("rr-sherpa").textContent), null, { timeout: 30000 }).catch(() => {});
  check("report: sherpas: a teammate's first clear with this player counts, earlier clears elsewhere don't", await p.textContent('[data-sherpas="prophecy"] dd') === "3" &&
    await p.isHidden('[data-sherpas="vault-of-glass"]') && await p.textContent("#rr-sherpa-total dd") === "3", await p.textContent("#rr-sherpa"));
  check("report: raids with no guide are listed as retired", /Crown of Sorrow 1 clear · fastest 1h 30m/.test(await p.textContent(".rr-retired")));
  check("report: links to the same player's seals and PvP", await p.locator('.rr-links a[href="seals.html?p=3-4611686018400000999"]').count() === 1 && await p.locator('.rr-links a[href="pvp.html?p=3-4611686018400000999"]').count() === 1);
  check("report: links to the player's full record on raid.report and dungeon.report", await p.locator('.rr-links a[href="https://raid.report/pc/4611686018400000999"]').count() === 1 && await p.locator('.rr-links a[href="https://dungeon.report/pc/4611686018400000999"]').count() === 1);
  check("report: links to the player's low-man record on d2lowman.report", await p.locator('.rr-links a[href="https://d2lowman.report/report/4611686018400000999"]').count() === 1);
  check("report: sherpas say they're Rally Flag's own count", /can differ slightly from raid\.report/.test(await p.textContent("#rr-sherpa")));
  check("report: the page says what Bungie's numbers count", /checkpoint/.test(await p.textContent(".rr-note")));
  let v = await axe(p); check("report: passes axe", !v.length, v.join(", "));
  pgcrCalls.length = 0;
  await p.reload(); await p.waitForSelector("#rr-name");
  await p.waitForFunction(() => /^Badges from/.test(document.getElementById("rr-progress").textContent), null, { timeout: 30000 });
  check("report: sherpas: the last count shows straight away on a later visit", await p.textContent('[data-sherpas="prophecy"] dd') === "3" && /Sherpas and full clears counted/.test(await p.textContent("#rr-sherpa")) &&
    await p.textContent('[data-full="prophecy"]') === " · 3 full");
  check("report: badges: run reports are kept, so a second look fetches none", !pgcrCalls.length && await badgesOf("vault-of-glass") === "Flawless Solo, Week One", pgcrCalls.join());
  check("report: a shared link opens the same report, and it's under Recent", await p.textContent("#rr-name") === "Testguard#0042" && /Testguard#0042/.test(await p.textContent("#rr-recent")));
  await p.click("#rr-recent-clear");
  check("report: Clear empties the recent searches and forgets them, with Undo", /Recent searches cleared/.test(await p.textContent("#rr-recent")) && await p.locator("#rr-recent .rr-chip").count() === 0 &&
    await p.evaluate(() => localStorage.getItem("rallyflag_report_recent")) === null && await p.evaluate(() => document.activeElement.id) === "rr-recent-undo");
  await p.click("#rr-recent-undo");
  check("report: Undo brings the recent searches back", /Testguard#0042/.test(await p.textContent("#rr-recent")) && await p.evaluate(() => JSON.parse(localStorage.getItem("rallyflag_report_recent")).length) === 1);
  await p.setViewportSize({ width: 390, height: 900 }); await p.waitForTimeout(300);
  check("report (phone): one card per row, full width, no sideways scroll", await p.evaluate(() => { const c = [...document.querySelectorAll(".rr-card")].slice(0, 2).map(x => x.getBoundingClientRect()); return c[1].top > c[0].bottom && c[0].width > innerWidth - 40 && document.documentElement.scrollWidth <= innerWidth; }));
  check("report: no script errors", !p.errors.length, p.errors.join("; "));
  await ctx.close();
});

// ---------- God Rolls page ↔ Locker ----------
// ---------- Clickjacking guard (nav.js) ----------
// ---------- Verity Fireteam Fashion (puzzle-helper.html) ----------
// ---------- Home: the Wrapped banner, December only ----------
await section("Wrapped banner", async () => {
  // A pinned clock upsets the home page's Twitch embed, so this checks the banner's state rather than
  // the page's errors (the site checks cover those on the real date).
  const p = await open({ url: BASE + "index.html", ready: "#rh[data-raid]" });
  const at = async when => { await p.clock.install({ time: new Date(when) }); await p.reload(); await p.waitForSelector("#rh[data-raid]", { state: "attached" });
    return p.evaluate(() => ({ hidden: document.getElementById("wrapped-banner").hidden, text: document.getElementById("wrapped-banner").textContent.replace(/\s+/g, " ").trim(), href: document.querySelector("#wrapped-banner a").getAttribute("href") })); };
  let b = await at("2026-12-10T12:00:00");
  check("home: the Wrapped banner shows in December, linking to Wrapped", !b.hidden && b.href === "wrapped.html" && /^Your 2026 Wrapped/.test(b.text), JSON.stringify(b));
  b = await at("2026-11-20T12:00:00");
  check("home: no Wrapped banner outside December", b.hidden, JSON.stringify(b));
  await p.context_.close();
});

// ---------- Wrapped (wrapped.html) ----------
await section("Wrapped", async () => {
  // One player's 2026, from routed Bungie data: two Vault of Glass clears (one a fresh solo flawless, one with a
  // teammate), a Prophecy duo, a failed raid run, two Crucible matches; the tally answers with percentages.
  const P = "4611686018400000777", C1 = "2305843009300000777";
  const ok = r => ({ status: 200, contentType: "application/json", body: JSON.stringify({ ErrorCode: 1, Response: r }) });
  const val = x => ({ basic: { value: x } });
  const act = (id, hash, period, o = {}) => ({ period, activityDetails: { referenceId: hash, directorActivityHash: hash, instanceId: id },
    values: { completed: val(o.completed ?? 1), completionReason: val(o.reason ?? 0), playerCount: val(o.players ?? 1), deaths: val(o.deaths ?? 0), kills: val(o.kills ?? 20), assists: val(0),
      timePlayedSeconds: val(o.secs ?? 3600), activityDurationSeconds: val(o.secs ?? 3600), standing: val(o.standing ?? 0) } });
  const HIST = { 4: [act("801", 3711931140, "2026-03-07T20:00:00Z", { secs: 1800 }), act("802", 3711931140, "2026-03-14T20:00:00Z", { players: 6, deaths: 2 }), act("803", 3711931140, "2026-03-21T20:00:00Z", { completed: 0, reason: 2 }),
    act("799", 3711931140, "2025-12-30T20:00:00Z")], 82: [act("804", 1077850348, "2026-05-02T18:00:00Z", { players: 2, deaths: 1, secs: 2400 })],
    5: [act("805", 1, "2026-10-10T18:00:00Z", { kills: 15, secs: 600 }), act("806", 1, "2026-10-11T18:00:00Z", { kills: 5, deaths: 10, standing: 1, secs: 600 })] };
  // Every activity (mode 0): a 2-hour strike the per-mode lists don't have, the raids again, and (like a gap in
  // Bungie's list) not the PvP matches, which still count from their own list.
  HIST[0] = [act("810", 2, "2026-08-01T18:00:00Z", { secs: 7200 })].concat(HIST[4], HIST[82]);
  const C2 = "2305843009300000778"; HIST[C2 + ":0"] = [act("810", 2, "2026-08-01T18:00:00Z", { secs: 3600 })]; // swapped character mid-strike: both stints count
  const who = (m, d, weapons) => ({ player: { destinyUserInfo: { membershipId: m, membershipType: 3, bungieGlobalDisplayName: m === P ? "Wrapguard" : "Friend", bungieGlobalDisplayNameCode: 7 } }, values: { deaths: val(d) },
    extended: { weapons: weapons || [] } });
  const gun = (h, k) => ({ referenceId: h, values: { uniqueWeaponKills: val(k) } });
  const PGCR = { 801: { activityWasStartedFromBeginning: true, period: "2026-03-07T20:00:00Z", entries: [who(P, 0, [gun(1234, 300)])] },
    802: { activityWasStartedFromBeginning: true, period: "2026-03-14T20:00:00Z", entries: [who(P, 2, [gun(1234, 50)]), who("4611686018400000778", 0)].concat(["81", "82", "83", "84"].map(x => who("46116860184000007" + x, 0))) },
    804: { activityWasStartedFromBeginning: true, period: "2026-05-02T18:00:00Z", entries: [who(P, 1), who("4611686018400000778", 0)] },
    // PvP: the friend on your side, someone on the other side (not a teammate); a Rumble-style match with no teams.
    805: { period: "2026-10-10T18:00:00Z", entries: [who(P, 0), who("4611686018400000778", 0), who("4611686018400000799", 3)].map((e, k) => (e.values.team = { basic: { value: k === 2 ? 17 : 16 } }, e)) },
    806: { period: "2026-10-11T18:00:00Z", entries: [who(P, 10), who("4611686018400000799", 1)] },
    // The strike (in mode 0 only): its kills count for weapons too.
    810: { period: "2026-08-01T18:00:00Z", entries: [who(P, 0, [gun(5678, 400)])] } };
  const p = await open({ url: BASE + "wrapped.html", ready: "#wr-form" });
  const ctx = p.context_;
  let posted = null;
  await ctx.route(/rallyflag-sync\.rallyflag\.workers\.dev\/wrapped\/tally/, r => { posted = r.request().postData(); r.fulfill({ status: 200, contentType: "application/json", headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify({ n: 120, percent: { raidClears: 81, dungeonClears: 30, hours: 55, pvpMatches: 12, pvpKd: 40, trialsWins: 0 } }) }); });
  await ctx.route(/SearchDestinyPlayerByBungieName/, r => r.fulfill(ok(JSON.parse(r.request().postData()).displayNameCode === 7 ? [{ membershipType: 3, membershipId: P, crossSaveOverride: 0 }] : [])));
  await ctx.route(new RegExp("/Profile/" + P + "/\\?components=100$"), r => r.fulfill(ok({ profile: { data: { userInfo: { bungieGlobalDisplayName: "Wrapguard", bungieGlobalDisplayNameCode: 7 } } } })));
  await ctx.route(new RegExp("/Account/" + P + "/Stats/\\?groups=1"), r => r.fulfill(ok({ characters: [{ characterId: C1, deleted: false }, { characterId: C2, deleted: false }] })));
  await ctx.route(/\/Character\/(\d+)\/Stats\/Activities\/\?mode=(\d+)/, r => { const [, c, m] = r.request().url().match(/Character\/(\d+)\/Stats\/Activities\/\?mode=(\d+)/); r.fulfill(ok({ activities: (c === C2 ? HIST[c + ":" + m] : HIST[m]) || [] })); });
  // Two accounts on the name (no cross save): the switcher under the name lists both, newest first.
  await ctx.route(new RegExp("/Profile/" + P + "/LinkedProfiles/"), r => r.fulfill(ok({ profiles: [{ membershipType: 2, membershipId: "4611686018400000770", dateLastPlayed: "2023-09-02T00:00:00Z" },
    { membershipType: 3, membershipId: P, dateLastPlayed: "2026-12-01T00:00:00Z" }, { membershipType: 1, membershipId: "4611686018400000771", isOverridden: true, dateLastPlayed: "2026-12-02T00:00:00Z" }] })));
  await ctx.route(/PostGameCarnageReport\/(\d+)\//, r => { const x = PGCR[r.request().url().match(/Report\/(\d+)\//)[1]]; r.fulfill(x ? ok(x) : { status: 404, body: "{}" }); });
  await ctx.route(/DestinyInventoryItemDefinition\/5678\//, r => r.fulfill(ok({ displayProperties: { name: "Sunshot", icon: "/common/destiny2_content/icons/y.jpg" }, inventory: { tierTypeName: "Exotic" } })));
  await ctx.route(/DestinyInventoryItemDefinition\/1234\//, r => r.fulfill(ok({ displayProperties: { name: "Fatebringer (Timelost)", icon: "/common/destiny2_content/icons/x.jpg" }, inventory: { tierTypeName: "Legendary" } })));
  await ctx.route(/\/common\/destiny2_content\/icons\//, r => r.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64") }));
  await p.fill("#wr-q", "Wrapguard#0007");
  await p.click("#wr-form button[type=submit]");
  await p.waitForSelector("#wr-h-low", { timeout: 20000 });
  await p.waitForTimeout(300);
  await p.waitForSelector(".rf-accounts", { timeout: 10000 }).catch(() => {});
  const accts = await p.evaluate(() => [...document.querySelectorAll(".rf-accounts a")].map(a => [a.textContent.replace(/\s+/g, " ").trim(), a.getAttribute("href"), a.getAttribute("aria-current")]));
  check("accounts: a name with two accounts lists both under the name (Steam current, then PlayStation; overridden left out), each linking to its own Wrapped",
    accts.length === 2 && /^Steam/.test(accts[0][0]) && accts[0][2] === "page" && /wrapped\.html\?p=3-4611686018400000777$/.test(accts[0][1]) && /^PlayStation\s*·?\s*played Sep 2023/.test(accts[1][0]) && /p=2-4611686018400000770/.test(accts[1][1]) && !accts[1][2], JSON.stringify(accts));
  check("wrapped: looks the player up and puts them in the address", /\?p=3-4611686018400000777$/.test(p.url()) && (await p.textContent("#wr-name")) === "Wrapguard#0007");
  check("wrapped: counts only this year's finished clears (2 raids, 1 dungeon)", /^2\s*clears/.test((await p.textContent("#wr-h-raids + .wr-big")).trim()) && /^1\s*clear/.test((await p.textContent("#wr-h-dungeons + .wr-big")).trim()));
  check("wrapped: the year's clears by raid, linked to the guide", await p.locator('.wr-bars a[href="raid-vault-of-glass.html"]').count() === 1);
  check("wrapped: Crucible K/D, wins and best game", /2\.00/.test(await p.textContent("#wr-h-pvp + .wr-big")) && /2 matches · 1 win · 20 kills · best game 15 kills/.test(await p.textContent("#wr-h-pvp ~ .wr-sub")));
  check("wrapped: the tally's percentages, only from half up", /81%/.test(await p.textContent("#wr-h-raids ~ .wr-ahead")) && await p.locator("#wr-h-dungeons ~ .wr-ahead").count() === 0 && /no names are kept/.test(await p.textContent("#wr-out > .wr-foot")));
  const body = JSON.parse(posted || "{}");
  check("wrapped: the tally gets the year's numbers and the account, no name", body.year === 2026 && body.id === P && body.type === 3 && body.raidClears === 2 && body.dungeonClears === 1 && body.pvpMatches === 2 && !/Wrapguard/.test(posted), posted);
  check("wrapped: hours count every activity once per character (strike, a mid-strike character swap, raids, dungeon, PvP), split by kind", body.hours === 7 && /PvE\s*7h raids 3h · dungeons 1h · everything else 3h\s*PvP\s*0h Crucible/.test(await p.textContent("#wr-h-when ~ .wr-split")), (await p.textContent("#wr-h-when ~ .wr-split")) + " / " + body.hours);
  check("wrapped: low-man counted like d2lowman.report (a solo flawless raid counts, a dungeon duo doesn't)", /Solo Flawless/.test(await p.textContent("#wr-h-low ~ .wr-rows")) && !/Duo|Prophecy/.test(await p.textContent("#wr-h-low ~ .wr-rows")) && /^1\s*low-man clear$/.test((await p.textContent("#wr-h-low + .wr-big")).trim().replace(/\s+/g, " ")));
  check("wrapped: fastest full clear and the favourite fireteam across PvE and PvP, your side only (linking to their Wrapped)", /30:00/.test(await p.textContent("#wr-h-fast ~ .wr-rows")) && await p.locator('#wr-h-team ~ .wr-rows a[href="wrapped.html?p=3-4611686018400000778"]').count() === 1 && /2 clears · 1 match together/.test(await p.textContent("#wr-h-team ~ .wr-rows")) && !/4611686018400000799/.test(await p.innerHTML("#wr-h-team ~ .wr-rows")) && /PvP matches/.test(await p.textContent("#wr-h-team + .wr-sub")));
  const guns = (await p.textContent(".wr-guns")).replace(/\s+/g, " ");
  // One cache, two players in the same raid: each gets their own weapons (the first cache kept the first player's for both).
  const two = await p.evaluate(async () => {
    const W = window.RallyFlagWrapped, store = new Map(), cache = { get: async k => store.get(k) || null, put: async (k, x) => { store.set(k, x); } };
    const val = x => ({ basic: { value: x } }), ent = (m, h, k) => ({ player: { destinyUserInfo: { membershipId: m, membershipType: 3, bungieGlobalDisplayName: m, bungieGlobalDisplayNameCode: 1 } }, values: { deaths: val(0), team: val(0) }, extended: { weapons: [{ referenceId: h, values: { uniqueWeaponKills: val(k) } }] } });
    const run = { period: "2026-03-01T00:00:00Z", activityDetails: { referenceId: 1, directorActivityHash: 1, instanceId: "77" }, values: { completed: val(1), completionReason: val(0), timePlayedSeconds: val(60), playerCount: val(2), kills: val(1) } };
    const api = async path => /groups=1/.test(path) ? { characters: [{ characterId: "1" }] } : /mode=(0|4)&/.test(path) ? { activities: [JSON.parse(JSON.stringify(run))] } : /InventoryItemDefinition\/(\d+)/.test(path) ? { displayProperties: { name: "gun" + path.match(/Definition\/(\d+)/)[1] } } : {};
    const stats = async () => ({ activityWasStartedFromBeginning: true, period: run.period, entries: [ent("1", 11, 500), ent("2", 22, 300)] });
    const o = id => ({ type: 3, id, year: 2026, api, stats, cache, raidActivities: { 1: ["vault-of-glass", "raid", 1, "Vault of Glass"] }, names: {}, full: true });
    const a = await W.compute(o("1")), b = await W.compute(o("2"));
    return [a.weapons.map(w => w.name + " " + w.kills).join(), b.weapons.map(w => w.name + " " + w.kills).join(), store.size];
  });
  // A name with two memberships and no cross save, the first with no Destiny account (kiatoki#8655): take the one that plays.
  const picked = await p.evaluate(async () => {
    const list = [{ membershipType: 1, membershipId: "11", crossSaveOverride: 0 }, { membershipType: 3, membershipId: "33", crossSaveOverride: 0 }, { membershipType: 2, membershipId: "22", crossSaveOverride: 0 }];
    const api = async path => { if (/\/1\/Profile\/11\//.test(path)) throw new Error("DestinyAccountNotFound"); return { profile: { data: { dateLastPlayed: /\/3\//.test(path) ? "2026-11-30T00:00:00Z" : "2024-01-01T00:00:00Z" } } }; };
    const a = await window.rallyFlagPickMembership(list, api);
    const cross = window.rallyFlagPickMembershipNow([{ membershipType: 1, membershipId: "11", crossSaveOverride: 3 }, { membershipType: 3, membershipId: "33", crossSaveOverride: 3 }]);
    // A membership the name search hides (Twisdid#9275: only an old PS4 account listed; LinkedProfiles also has Steam).
    const hidden = await window.rallyFlagPickMembership([{ membershipType: 2, membershipId: "22", crossSaveOverride: 0 }], async path => {
      if (/\/2\/Profile\/22\/LinkedProfiles\//.test(path)) return { profiles: [{ membershipType: 2, membershipId: "22", dateLastPlayed: "2023-09-02T00:00:00Z" }, { membershipType: 3, membershipId: "33", dateLastPlayed: "2026-12-05T00:00:00Z" }, { membershipType: 1, membershipId: "11", isOverridden: true, dateLastPlayed: "2026-12-06T00:00:00Z" }] };
      throw new Error("unexpected " + path); });
    return [a.membershipId, cross.membershipId, window.rallyFlagMembershipChoice(list), hidden.membershipType + "-" + hidden.membershipId];
  });
  check("lookups: a name with several accounts and no cross save picks the one Destiny knows, played last (hidden ones too, from LinkedProfiles); cross save's primary otherwise", picked[0] === "33" && picked[1] === "33" && / data-ms="1-11,3-33,2-22"/.test(picked[2]) && picked[3] === "3-33", JSON.stringify(picked));
  check("wrapped: two players looked up in one browser each get their own weapons from a shared run", two[0] === "gun11 500" && two[1] === "gun22 300" && two[2] === 1, JSON.stringify(two));
  check("wrapped: weapons merge versions by name (Timelost) and count every activity (a strike's Sunshot leads)", /^Sunshot\s*400 kills\s*Fatebringer\s*350 kills/.test(guns.trim()) && /every activity/.test(await p.textContent("#wr-h-guns ~ .wr-note")), guns);
  // The share cards: a scroll-snap row of the card in all 9 themes, starting on Solar whatever the site theme.
  const theme = "solar";
  const state = () => p.evaluate(() => { const t = document.getElementById("wr-track"), cur = t.querySelector(".is-current"), r = t.getBoundingClientRect(), c = cur.getBoundingClientRect();
    const d = cur.getContext("2d").getImageData(0, 0, cur.width, cur.height).data; let lit = 0; for (let i = 0; i < d.length; i += 4 * 53) if (d[i] + d[i + 1] + d[i + 2] > 400) lit++;
    return { name: document.getElementById("wr-theme-name").textContent, label: cur.getAttribute("aria-label"), cards: t.querySelectorAll(".wr-card:not([data-copy])").length, copy: cur.hasAttribute("data-copy"), centred: Math.abs((c.left + c.right) / 2 - (r.left + r.right) / 2) < 3,
      w: cur.width, h: cur.height, lit, dots: document.querySelectorAll('.wr-dots [aria-current="true"]').length }; });
  let st = await state();
  check("wrapped: 9 share cards, Solar in the middle (not the site's theme), drawn", st.cards === 9 && new RegExp("^" + theme + " · \\d of 9$", "i").test(st.name) && st.centred && st.w === 540 && st.h === 960 && st.lit > 100 && st.dots === 1 &&
    /Share card, \w+ theme: Wrapguard#0007, 2026\. .*Raid clears 2/.test(st.label), JSON.stringify(st) + " vs " + theme);
  const n0 = st.name;
  await p.click('.wr-arrow[data-step="1"]'); await p.waitForTimeout(900);
  st = await state();
  check("wrapped: Next theme scrolls the next card to the middle", st.name !== n0 && st.centred, JSON.stringify(st));
  await p.click('.wr-dots [data-theme-i="1"]'); await p.waitForTimeout(900);
  st = await state();
  check("wrapped: a dot scrolls straight to its theme (Void)", /^Void · 2 of 9$/.test(st.name) && st.centred && /Void theme/.test(st.label), JSON.stringify(st));
  // It wraps around: Next from the last theme goes on to the first (landing on the real card, not a copy), Previous back again.
  await p.click('.wr-dots [data-theme-i="8"]'); await p.waitForTimeout(900);
  const startLeft = await p.evaluate(() => document.getElementById("wr-track").scrollLeft);
  await p.click('.wr-arrow[data-step="1"]'); await p.waitForTimeout(1100);
  st = await state();
  check("wrapped: Next from Eclipse wraps on to Solar (the real card)", /^Solar · 1 of 9$/.test(st.name) && !st.copy && st.centred, JSON.stringify(st) + " from " + startLeft);
  await p.click('.wr-arrow[data-step="-1"]'); await p.waitForTimeout(1100);
  st = await state();
  check("wrapped: Previous from Solar wraps back to Eclipse", /^Eclipse · 9 of 9$/.test(st.name) && !st.copy && st.centred, JSON.stringify(st));
  await p.click('.wr-dots [data-theme-i="1"]'); await p.waitForTimeout(900);
  const side = await p.evaluate(() => { const c = document.querySelector('.wr-card[data-card="2"]'); return [getComputedStyle(c).opacity, getComputedStyle(document.querySelector(".wr-card.is-current")).opacity]; });
  check("wrapped: the cards beside the middle one are faded", +side[0] < 0.8 && +side[1] > 0.95, side.join(" / "));
  await p.click('[data-shape="square"]'); await p.waitForTimeout(600);
  st = await state();
  check("wrapped: Square redraws every card square and keeps the theme in the middle", st.w === 540 && st.h === 540 && /^Void/.test(st.name) && st.centred && await p.getAttribute('[data-shape="square"]', "aria-checked") === "true", JSON.stringify(st));
  const [dl] = await Promise.all([p.waitForEvent("download", { timeout: 5000 }), p.click("#wr-save")]);
  const png = fs.readFileSync(await dl.path());
  check("wrapped: Save image downloads the middle card full size (1080×1080 PNG, Void)", dl.suggestedFilename() === "rally-flag-wrapped-2026-Wrapguard-void-square.png" && png.readUInt32BE(16) === 1080 && png.readUInt32BE(20) === 1080, dl.suggestedFilename() + " " + png.readUInt32BE(16) + "x" + png.readUInt32BE(20));
  await p.setViewportSize({ width: 390, height: 900 }); await p.waitForTimeout(300);
  check("wrapped (phone): panels one a row, no sideways scroll", await p.evaluate(() => { const c = [...document.querySelectorAll(".wr-grid > .wr-panel")].slice(0, 2).map(x => x.getBoundingClientRect()); return c[1].top > c[0].bottom && document.documentElement.scrollWidth <= innerWidth; }));
  check("wrapped: no script errors", !p.errors.length, p.errors.join(" | "));
  await ctx.close();
});

await section("Fireteam", async () => {
  const p = await open({ url: BASE + "puzzle-helper.html?tool=verity-solver", ready: "[data-panel=\"fireteam\"]" });
  const ctx = p.context_;
  const ok = r => ({ status: 200, contentType: "application/json", body: JSON.stringify({ ErrorCode: 1, Response: r }) });
  const chars = DEMO.characters.data, eqp = DEMO.characterEquipment.data;
  const gearOf = cls => eqp[Object.keys(chars).find(k => chars[k].classType === cls)].items;
  // Five players; one name is HTML (Steam names can be anything).
  const team = [["Searcher", 1], ["Hunt2", 1], ['<img src=x onerror="window.__pwn=1">', 2], ["Tank", 0], ["Hunt3", 1]].map(([n, c], i) => ({ n, c, id: "461168601840000020" + i }));
  const prof = pl => ({ profile: { data: { userInfo: { bungieGlobalDisplayName: pl.n } } }, characters: { data: { "1": { characterId: "1", classType: pl.c, dateLastPlayed: "2026-11-22T10:00:00Z" } } },
    characterEquipment: { data: { "1": { items: gearOf(pl.c) } } }, profileTransitoryData: { data: { partyMembers: team.map(t => ({ membershipId: t.id })) } } });
  await ctx.route(/SearchDestinyPlayerByBungieName/, r => r.fulfill(ok([{ membershipType: 3, membershipId: team[0].id, crossSaveOverride: 3 }])));
  await ctx.route(/\/LinkedProfiles\//, r => { const t = team.find(x => r.request().url().includes(x.id)); r.fulfill(ok({ profiles: [{ membershipId: t.id, membershipType: 3, bungieGlobalDisplayName: t.n }] })); });
  await ctx.route(/\/Destiny2\/3\/Profile\/\d+\/\?components=/, r => { const t = team.find(x => r.request().url().includes(x.id)); r.fulfill(ok(prof(t))); });
  await ctx.route(/Manifest\/DestinyInventoryItemDefinition\/(\d+)\//, r => { const h = r.request().url().match(/Definition\/(\d+)/)[1];
    r.fulfill(ok({ displayProperties: { name: "Item " + h, icon: "/common/destiny2_content/icons/x.jpg" }, inventory: { tierType: h.endsWith("7") ? 6 : 5 } })); });
  await ctx.route(/bungie\.net\/common\/destiny2_content\/icons\//, r => r.fulfill({ status: 200, contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' }));
  await p.click('[data-panel="fireteam"]');
  await p.fill("#ft-search-input", "Searcher#0001"); await p.click("#ft-search-btn");
  await p.waitForSelector(".ft-class"); await p.waitForTimeout(1200);
  const b = await p.evaluate(() => ({ groups: [...document.querySelectorAll(".ft-class-h")].map(h => h.textContent.replace(/\s+/g, " ").trim()),
    cols: [...document.querySelectorAll(".ft-class")].map(g => [...g.querySelectorAll(".ft-name")].map(n => n.textContent)),
    rows: [...document.querySelector(".ft-col").querySelectorAll(".ft-gear-slot")].map(x => x.dataset.ftGearSlot).join(),
    imgs: document.querySelectorAll(".ft-gear-slot img").length, alt: (document.querySelector(".ft-gear-slot img") || {}).alt,
    searched: (document.querySelector(".ft-name.searched") || {}).textContent, pwn: window.__pwn || 0, injected: document.querySelectorAll("#ft-all-grid img[onerror]").length }));
  check("fireteam: one group per class (Hunter, Titan, Warlock) with a count, the searched player first and marked", b.groups.join("|") === "Hunter 3|Titan 1|Warlock 1" && b.cols[0][0].startsWith("Searcher") && /the player you searched/.test(b.searched), JSON.stringify(b));
  check("fireteam: every column has the same six slots in order, with item icons named for screen readers", b.rows === "helmet,arms,chest,legs,classitem,ghost" && b.imgs >= 20 && /^Helmet: Item \d+$/.test(b.alt), JSON.stringify(b));
  check("fireteam: a player name made of HTML shows as text", !b.pwn && !b.injected && b.cols[2][0] === '<img src=x onerror="window.__pwn=1">', JSON.stringify(b.cols));
  await p.click('.ft-settings-row input[data-ft-slot="ghost"]');
  check("fireteam: unticking a slot hides that row for everyone", await p.evaluate(() => [...document.querySelectorAll('.ft-gear-slot[data-ft-gear-slot="ghost"]')].every(x => getComputedStyle(x).display === "none")));
  const v = await axe(p); check("fireteam: passes axe", !v.length, v.join(", "));
  check("fireteam: no script errors", !p.errors.length, p.errors.join("; "));
  await ctx.close();
});

await section("Frames", async () => {
  const p = await open({ url: BASE + "faq.html", ready: "main" });
  const ctx = p.context_;
  const host = (url, html) => ctx.route(url, r => r.fulfill({ status: 200, contentType: "text/html", body: html }));
  await host("https://evil.example/", '<!DOCTYPE html><title>x</title><iframe id="f" src="' + BASE + 'faq.html" width="1000" height="700"></iframe>');
  await p.goto("https://evil.example/"); await p.waitForTimeout(2500);
  const f = p.frame({ url: BASE + "faq.html" });
  const st = await f.evaluate(() => ({ alert: (document.querySelector('[role="alert"]') || {}).textContent || "", inert: !!document.querySelector("main").closest("[inert]"),
    link: (document.querySelector('[role="alert"] a') || {}).target, top: document.elementFromPoint(innerWidth / 2, innerHeight / 2).closest('[role="alert"]') !== null }));
  check("frames: inside another site, a page is inert behind a notice that opens it in its own tab", /can't be used inside another website/.test(st.alert) && st.inert && st.link === "_blank" && st.top, JSON.stringify(st));
  // Our own page framing ours is fine.
  await p.goto(BASE + "faq.html"); await p.waitForSelector("main");
  await p.evaluate(b => { const i = document.createElement("iframe"); i.src = b + "codes.html"; i.width = 900; i.height = 600; document.body.appendChild(i); }, BASE);
  await p.waitForTimeout(2500);
  const own = await p.frame({ url: BASE + "codes.html" }).evaluate(() => ({ alert: !!document.querySelector('[role="alert"]'), inert: !!document.querySelector("main").closest("[inert]") }));
  check("frames: a frame of our own page isn't blocked", !own.alert && !own.inert, JSON.stringify(own));
  check("frames: a normal visit isn't blocked", !(await p.evaluate(() => !!document.querySelector("main").closest("[inert]"))));
  await ctx.close();
});

// ---------- Quick search (nav.js) ----------
await section("Quick search", async () => {
  const p = await open({ url: BASE + "faq.html", ready: "main" });
  const results = () => p.$$eval("#qs-list .qs-item", l => l.map(a => a.getAttribute("href")));
  await p.keyboard.press("/");
  check("quick search: / opens it with the cursor in the box, listing pages", await p.evaluate(() => document.getElementById("qs").open && document.activeElement.id === "qs-input") && (await results()).includes("this-week.html"));
  await p.keyboard.type("atheon"); await p.waitForFunction(() => window.RallyFlagSearchIndex, null, { timeout: 10000 }); await p.waitForTimeout(200);
  const r = await results();
  check("quick search: finds an encounter and an armor set, plus a weapon search", r.includes("raid-vault-of-glass.html#encounter-atheon-time-s-conflux") && r.includes("armor-set-bonuses.html?highlight=atheons-memory") && r[r.length - 1] === "weapons.html?q=atheon" && /results/.test(await p.textContent("#qs-status")), r.join(" "));
  await p.keyboard.press("ArrowDown"); await p.keyboard.press("ArrowDown");
  check("quick search: arrows move through the results", await p.evaluate(() => document.activeElement.classList.contains("qs-item") && document.activeElement === document.querySelectorAll(".qs-item")[1]));
  let v = await axe(p); check("quick search: passes axe while open", !v.length, v.join(", "));
  await p.keyboard.press("Escape");
  check("quick search: Escape closes it", !(await p.evaluate(() => document.getElementById("qs").open)));
  await p.click("#nav-search-btn"); await p.fill("#qs-input", "weakened prey"); await p.keyboard.press("Enter");
  await p.waitForURL(/builds\.html#build-weakened-prey$/); await p.waitForTimeout(800);
  check("quick search: the search button works, and Enter opens the top result (a build card, opened)", await p.evaluate(() => document.getElementById("build-weakened-prey").classList.contains("expanded")));
  await p.keyboard.press("Control+k");
  check("quick search: Ctrl+K opens it too", await p.evaluate(() => document.getElementById("qs").open));
  check("quick search: no script errors", !p.errors.length, p.errors.join("; "));
  await p.context_.close();
  // The Locker keeps "/" for its own search; Ctrl+K still opens the quick search.
  const L = await open({ url: BASE + "locker.html?demo", ready: "#locker-app:not([hidden])" });
  await L.keyboard.press("/");
  check("quick search: on the Locker, / still goes to the Locker's search", await L.evaluate(() => document.activeElement.id === "locker-search" && !(document.getElementById("qs") || {}).open));
  await L.evaluate(() => document.activeElement.blur()); await L.keyboard.press("Control+k");
  check("quick search: on the Locker, Ctrl+K opens it", await L.evaluate(() => !!(document.getElementById("qs") || {}).open));
  await L.context_.close();
});

// ---------- Crucible & Trials (PvP section) ----------
await section("PvP", async () => {
  const P = "4611686018400000777";
  const ok = r => ({ status: 200, contentType: "application/json", body: JSON.stringify({ ErrorCode: 1, Response: r }) });
  const st = (entered, won, kills, deaths, assists, kd, secs) => ({ allTime: { activitiesEntered: { basic: { value: entered } }, activitiesWon: { basic: { value: won } }, kills: { basic: { value: kills } }, deaths: { basic: { value: deaths } },
    assists: { basic: { value: assists } }, killsDeathsRatio: { basic: { value: kd, displayValue: kd.toFixed(2) } }, killsDeathsAssists: { basic: { value: (kills + assists / 2) / deaths } }, bestSingleGameKills: { basic: { value: 25 } }, secondsPlayed: { basic: { value: secs } } } });
  const metric = n => ({ objectiveProgress: { progress: n } });
  const p = await open({ url: BASE + "pvp.html", ready: "#rr-form" });
  const ctx = p.context_;
  // The lookup box: a real label ("Bungie name") that floats up while typing; the format hint shows only when focused.
  const lab = async () => p.evaluate(() => { const i = document.getElementById("rr-q"), l = i.labels[0]; return { name: l.textContent, size: getComputedStyle(l).fontSize, hint: getComputedStyle(i, "::placeholder").color }; });
  const l0 = await lab(); await p.focus("#rr-q"); await p.waitForTimeout(300); const l1 = await lab();
  check("pvp: the lookup box has a visible label that floats up (smaller) on focus", l0.name === "Bungie name" && l0.size === "15px" && l1.size === "12px" && l0.hint !== l1.hint, JSON.stringify([l0, l1]));
  await p.locator("main h1").click();
  // This weekend's three maps. No player is built in: a fresh browser asks for a lookup.
  // (On a Trials Saturday: on other days, like Iron Banner weeks, the card says it's off instead.)
  await p.clock.install({ time: new Date("2026-11-14T12:00:00Z") }); await p.reload(); await p.waitForSelector("#pv-weekend .pv-wk-h"); await p.waitForTimeout(800);
  check("pvp: with no known players the Trials card asks for a lookup (no player built in)", /Look up a player to see this weekend's maps\./.test(await p.innerText("#pv-weekend")) && !/4611686018446797442/.test(await p.evaluate(() => fetch("assets/pvp.js").then(r => r.text()))), await p.innerText("#pv-weekend"));
  // A recent lookup who hasn't played since Friday: the card follows their latest match to a
  // player who has (and remembers them as the next place to start).
  const SEED = "4611686018400000999", ACTIVE = "4611686018400000888", poolCalls = [];
  await ctx.route(new RegExp("/Profile/" + SEED + "/\\?components=200$"), r => { poolCalls.push("seed"); r.fulfill(ok({ characters: { data: { "9": { characterId: "9", dateLastPlayed: "2026-11-10T00:00:00Z" } } } })); });
  await ctx.route(/\/Character\/9\/Stats\/Activities\/\?mode=84&count=1$/, r => r.fulfill(ok({ activities: [{ period: "2026-11-09T20:00:00Z", activityDetails: { referenceId: 222, instanceId: "50", mode: 84 } }] })));
  await ctx.route(/stats\.bungie\.net\/Platform\/Destiny2\/Stats\/PostGameCarnageReport\/50\//, r => { poolCalls.push("pgcr"); r.fulfill(ok({ entries: [{ player: { destinyUserInfo: { membershipType: 2, membershipId: SEED } } }, { player: { destinyUserInfo: { membershipType: 3, membershipId: ACTIVE } } }] })); });
  await ctx.route(new RegExp("/Profile/" + ACTIVE + "/\\?components=200$"), r => r.fulfill(ok({ characters: { data: { "8": { characterId: "8", dateLastPlayed: "2026-11-14T11:00:00Z" } } } })));
  await ctx.route(/\/Character\/8\/Stats\/Activities\/\?mode=84&count=25$/, r => r.fulfill(ok({ activities: [301, 302, 301, 303].map((h, i) => ({ period: "2026-11-14T0" + i + ":00:00Z", activityDetails: { referenceId: h, instanceId: "6" + i, mode: 84 } })) })));
  await ctx.route(/Manifest\/DestinyActivityDefinition\/30[123]\//, r => r.fulfill(ok({ displayProperties: { name: { 301: "Widow's Court", 302: "Pacifica", 303: "Javelin-4" }[r.request().url().match(/30[123]/)[0]] } })));
  // A Saturday during Trials (Friday 17:00 UTC to Tuesday 17:00 UTC).
  await p.evaluate(s => localStorage.setItem("rallyflag_report_recent", JSON.stringify([{ name: "Seedling#0001", p: "2-" + s }])), SEED);
  await p.reload(); await p.waitForSelector("#pv-weekend .pv-wk-h"); await p.waitForTimeout(800);
  await p.waitForFunction(() => /This weekend's maps:/.test(document.getElementById("pv-weekend").innerText), null, { timeout: 10000 }).catch(() => {});
  check("pvp: the Trials card names this weekend's three maps before any lookup", /This weekend's maps: Javelin-4, Pacifica and Widow's Court\./.test(await p.innerText("#pv-weekend")) && /Each weekend has three maps, mixed between matches/.test(await p.innerText("#pv-weekend")), await p.innerText("#pv-weekend"));
  check("pvp: …found through the seed's latest match, and the active player is the next seed", poolCalls.join() === "seed,pgcr" && await p.evaluate(a => (JSON.parse(localStorage.getItem("rallyflag_trials_seed")) || [])[1] === a, ACTIVE), poolCalls.join());
  await p.reload(); await p.waitForSelector("#pv-weekend .pv-wk-h"); await p.waitForTimeout(800);
  check("pvp: the weekend's maps are kept for the weekend (no lookups on the next visit)", poolCalls.length === 2 && /This weekend's maps: Javelin-4/.test(await p.innerText("#pv-weekend")), poolCalls.join());
  check("pvp: the Iron Banner card gives the next expected week (every 4 weeks from 20 Oct), before any lookup", /Next expected Tuesday, Nov 17/.test(await p.innerText("#pv-ib")) && /in 3 days 5 h/.test(await p.innerText("#pv-ib")), await p.innerText("#pv-ib"));
  check("pvp: the Trials card says it's live and when it ends, before any lookup", /Live now/.test(await p.innerText("#pv-weekend")) && /ends in 3 days 5 h/.test(await p.innerText("#pv-weekend")), await p.innerText("#pv-weekend"));
  // This weekend's match (on Endless Vale) and last weekend's (Meltdown, not counted).
  await ctx.route(/\/Character\/1\/Stats\/Activities\/\?mode=84/, r => r.fulfill(ok({ activities: [
    { period: "2026-11-14T02:00:00Z", activityDetails: { referenceId: 111, instanceId: "1", mode: 84 } },
    { period: "2026-11-07T02:00:00Z", activityDetails: { referenceId: 222, instanceId: "2", mode: 84 } }] })));
  await ctx.route(/Manifest\/DestinyActivityDefinition\/(111|222)\//, r => r.fulfill(ok({ displayProperties: { name: /111/.test(r.request().url()) ? "Endless Vale" : "Meltdown" } })));
  await ctx.route(/SearchDestinyPlayerByBungieName/, r => r.fulfill(ok([{ membershipType: 3, membershipId: P, crossSaveOverride: 0 }])));
  await ctx.route(new RegExp("/Profile/" + P + "/\\?components=100,200,204,1100"), r => r.fulfill(ok({ profile: { data: { userInfo: { bungieGlobalDisplayName: "Pvpguard", bungieGlobalDisplayNameCode: 7 } } },
    characters: { data: { "1": { characterId: "1", classType: 1, light: 2000, dateLastPlayed: "2026-10-30T00:00:00Z" } } },
    // Trials listed, and Iron Banner too (off its expected weeks: Bungie's list wins).
    characterActivities: { data: { "1": { availableActivities: [{ activityHash: 2723561970, isVisible: true }, { activityHash: 2870733370, isVisible: true }] } } },
    // Trials: 20 flawless tickets (Season 10 to Episode 2) + 3 passages (Episode 3 on) = 23 flawless; 500 wins since Season 10.
    metrics: { data: { metrics: { 1765255052: metric(20), 3273582723: metric(3), 1365664208: metric(500), 3157801630: metric(321), 3046315288: metric(4), 3787323274: metric(3), 1876673954: metric(0), 2091173752: metric(17), 429382583: metric(12), 2161492053: metric(150), 1196938828: metric(2), 902410069: metric(40) } } } })));
  let statsUrl = "";
  await ctx.route(new RegExp("/Account/" + P + "/Character/0/Stats/"), r => { statsUrl = r.request().url();
    r.fulfill(ok({ allPvP: st(1000, 550, 9000, 8000, 3000, 1.125, 1206000), pvpCompetitive: st(400, 240, 4000, 3000, 1000, 1.333, 400000), rumble: st(20, 2, 300, 250, 10, 1.2, 9000), trials_of_osiris: st(50, 20, 200, 300, 50, 0.667, 30000) })); });
  await p.fill("#rr-q", "Pvpguard#7"); await p.click("#rr-form [type=submit]"); await p.waitForSelector("#rr-name");
  const text = sel => p.innerText(sel).then(t => t.replace(/\s+/g, " ").trim());
  check("pvp: a lookup reads every character's stats at once (character 0) for each playlist and Trials", /\/Character\/0\/Stats\/\?modes=5,69,70,10,19,12,48,84/.test(statsUrl), statsUrl);
  check("pvp: the banner has matches, K/D, win rate and flawless (tickets + passages)", /Crucible matches 1,000 K\/D 1\.13 Win rate 55\.0% Flawless 23/.test(await text(".rr-totals")), await text(".rr-totals"));
  const cards = await p.$$eval(".pv-card", cs => cs.map(c => c.innerText.replace(/\s+/g, " ")));
  check("pvp: a card per playlist, with K/D, matches, win rate, KDA, kills and time (past 100h in hours)", cards.length === 8 && /All Crucible 1\.13 K\/D Matches 1,000 Win rate 55\.0%.*Time played 335h/.test(cards[0]), cards[0]);
  check("pvp: every playlist card has art, as the raid cards: Bungie's playlist art, the Crucible crest for All Crucible and Quickplay", await p.$$eval(".pv-card .art-thumb img", i => i.map(x => x.getAttribute("src"))).then(l => l.length === 8 && new Set(l).size === 7 && l[0] === "assets/art/crucible.jpg" && l[2] === l[0] && l.filter((u, i) => i !== 0 && i !== 2).every(u => /^https:\/\/www\.bungie\.net\/img\/destiny_content\/pgcr\/[a-z_]+\.jpg$/.test(u)) && /trials\.jpg$/.test(l[7])));
  check("pvp: playlists with no matches say so", /Quickplay No matches yet/.test(cards[2]), cards[2]);
  check("pvp: Rumble (free-for-all) says first place, not win rate", /Rumble.*First place 10\.0%/.test(cards[6]), cards[6]);
  check("pvp: Trials counters come from Bungie's metrics; a missing one shows a dash", /Flawless .*23 Wins 500/.test(await p.$$eval("#rr-out .pv-tiles", t => t[1].innerText.replace(/\s+/g, " "))) && /Gold medals 321/.test(await text("#rr-out .pv-tiles")) && /Undefeated matches –/.test(await text("#rr-out .pv-tiles")), await text("#rr-out .pv-tiles"));
  check("pvp: links to trials.report, crucible.report and their raid & dungeon report", await p.locator('.rr-links a[href="https://trials.report/report/3/' + P + '"]').count() === 1 &&
    await p.locator('.rr-links a[href="https://crucible.report/report/3/' + P + '"]').count() === 1 && await p.locator('.rr-links a[href="report.html?p=3-' + P + '"]').count() === 1);
  check("pvp: the menu has a PvP section with Crucible & Trials", await p.evaluate(() => [...document.querySelectorAll(".nav-menu-section-label")].some(l => /PvP/.test(l.textContent)) || /Crucible &amp; Trials|Crucible & Trials/.test(document.getElementById("site-nav").innerHTML)));
  await p.waitForFunction(() => /Maps they've played/.test(document.getElementById("pv-weekend").innerText), null, { timeout: 10000 }).catch(() => {});
  const wk = (await p.innerText("#pv-weekend")).replace(/\s+/g, " ");
  check("pvp: the Trials card shows the player's weekend: weekly counters and this weekend's maps only", /Pvpguard#0007's weekend/.test(wk) && /Wins 4 Best win streak 3 Best flawless streak 0 Opponents defeated 17/.test(wk) && /played this weekend: Endless Vale\./.test(wk) && !/Meltdown/.test(wk) && !/may be off/.test(wk), wk);
  const ib = (await p.innerText("#pv-ib")).replace(/\s+/g, " ");
  check("pvp: a lookup where Bungie lists Iron Banner makes it live (confirmed), with the player's Iron Banner counters", /Live now/.test(ib) && /Confirmed: Bungie lists Iron Banner as open for Pvpguard#0007/.test(ib) && /Wins this season 12 .*Opponents defeated This season 150 Gold medals 2 Rank-ups 40/.test(ib), ib);
  check("pvp: the URL carries the player and it's under Recent", /\?p=3-4611686018400000777$/.test(p.url()) && /Pvpguard#0007/.test(await text("#rr-recent")));
  let v = await axe(p); check("pvp: passes axe", !v.length, v.join(", "));
  await p.setViewportSize({ width: 390, height: 900 }); await p.waitForTimeout(300);
  check("pvp (phone): one card per row, no sideways scroll", await p.evaluate(() => { const c = [...document.querySelectorAll(".pv-card")].slice(0, 2).map(x => x.getBoundingClientRect()); return c[1].top > c[0].bottom && document.documentElement.scrollWidth <= innerWidth; }));
  // A Wednesday: between weekends.
  // (No player: the mock lists Trials and Iron Banner both, which Bungie never does.)
  await p.clock.setSystemTime(new Date("2026-11-18T12:00:00Z")); await p.goto(BASE + "pvp.html"); await p.waitForSelector("#pv-weekend .pv-wk-h"); await p.waitForTimeout(800);
  check("pvp: in an expected Iron Banner week the card says it's live until next Tuesday", /Live now/.test(await p.innerText("#pv-ib")) && /ends in 6 days 5 h/.test(await p.innerText("#pv-ib")), await p.innerText("#pv-ib"));
  // Trials and Iron Banner never share a week: this weekend is off, the next one is Friday Nov 27.
  const off = (await p.innerText("#pv-weekend")).replace(/\s+/g, " ");
  check("pvp: in an Iron Banner week the Trials card says it's off this weekend and when it's back", /Off this weekend/.test(off) && /Iron Banner week/.test(off) && /Next Trials weekend starts .*Nov 27/.test(off) && /in 9 days 5 h/.test(off) && !/Live now/.test(off), off);
  v = await axe(p); check("pvp: passes axe (Trials off, Iron Banner on)", !v.length, v.join(", "));
  // An ordinary Wednesday after it: between weekends.
  await p.clock.setSystemTime(new Date("2026-11-25T12:00:00Z")); await p.reload(); await p.waitForSelector("#pv-weekend .pv-wk-h"); await p.waitForTimeout(800);
  check("pvp: between weekends the card says when Trials starts next", /Next weekend starts/.test(await p.innerText("#pv-weekend")) && /in 2 days 5 h/.test(await p.innerText("#pv-weekend")), await p.innerText("#pv-weekend"));
  check("pvp: no script errors", !p.errors.length, p.errors.join("; "));
  await ctx.close();
});

await section("God Rolls", async () => {
  // The page and the Locker's God Rolls tab read the same profile: "Find in Locker" is on exactly the cards with a copy.
  const g = await open({ real: true, url: BASE + "god-rolls.html", ready: "#weapon-grid .weapon-card" });
  await g.waitForFunction(() => document.querySelectorAll(".weapon-actions button").length === document.querySelectorAll(".weapon-card").length, null, { timeout: 150000 });
  const page = await g.$$eval(".weapon-card", cs => Object.fromEntries(cs.map(c => [c.id.slice(7), !!c.querySelector(".weapon-actions a[href^='locker.html?q=']")])));
  check("god rolls: the page doesn't repeat how good your copy is", !(await g.locator(".weapon-own").count()) && !/best copy/i.test(await g.textContent("#weapon-grid")) && /compare in your Locker/.test(await g.textContent("#owned-auth-row")));
  // Same browser (the wish list is shared through this browser's storage).
  const L = await g.context_.newPage(); L.errors = []; L.on("pageerror", e => L.errors.push(e.message));
  await L.goto(BASE + "locker.html#godrolls"); await L.waitForSelector("#locker-app:not([hidden])", { timeout: 120000 }); await L.waitForTimeout(1500);
  const tab = await L.$$eval(".chase-row", rs => rs.map(r => [r.querySelector("[href*='#weapon-']").getAttribute("href").split("#weapon-")[1], !!r.querySelector("[data-chase-show]")]));
  const differ = tab.filter(([slug, has]) => page[slug] != null && page[slug] !== has);
  check("god rolls: Find in Locker is on exactly the cards the Locker has copies of", tab.length >= 25 && !differ.length, JSON.stringify(differ.slice(0, 3)));
  check("god rolls: the tab lists to chase first, then the ones you have", await L.locator(".chase-list h2").first().textContent().then(t => /To chase/.test(t)) && /\d+\/\d+/.test(await L.textContent("#godrolls-count")));
  let v = await axe(L); check("god rolls: the Locker tab passes axe", !v.length, v.join(", "));
  // Wish list, both ways: added in the Locker, shown on the page; removed on the page, gone in the Locker.
  const slug = await L.getAttribute("[data-chase-wish]", "data-chase-wish");
  await L.click('[data-chase-wish="' + slug + '"]');
  check("god rolls: Add to wish list in the tab", await L.getAttribute('[data-chase-wish="' + slug + '"]', "aria-pressed") === "true" && await L.evaluate(() => document.activeElement.dataset.chaseWish) === slug);
  await g.reload(); await g.waitForSelector("#acts-" + slug + " button", { state: "attached", timeout: 120000 });
  check("god rolls: the page shows it on your wish list", /On wish list/.test(await g.textContent("#acts-" + slug + " button")) && await g.getAttribute("#acts-" + slug + " button", "aria-pressed") === "true");
  await g.click("#weapon-" + slug + " .weapon-head"); await g.click("#acts-" + slug + " button");
  check("god rolls: removing it on the page", /Add to wish list/.test(await g.textContent("#acts-" + slug + " button")) && await g.evaluate(() => JSON.stringify(JSON.parse(localStorage.getItem("rallyflag_locker_wishes")))) === "{}");
  await L.reload(); await L.waitForSelector("#locker-app:not([hidden])"); await L.click("#tab-godrolls");
  check("god rolls: …and the Locker sees it gone", await L.getAttribute('[data-chase-wish="' + slug + '"]', "aria-pressed") === "false");
  // Find it in your Locker: a copy's card links to a Locker search that shows it.
  const find = g.locator(".weapon-actions a[href^='locker.html?q=']").first();
  const href = await find.getAttribute("href");
  check("god rolls: cards with a copy link to it in the Locker", await g.locator(".weapon-actions a[href^='locker.html?q=']").count() >= 10, href);
  await L.goto(BASE + href); await L.waitForSelector("#locker-app:not([hidden])"); await L.waitForTimeout(800);
  const q = new URLSearchParams(href.split("?")[1]).get("q");
  check("god rolls: the link opens the Locker on that search", await L.inputValue("#locker-search") === q && await L.locator("#buckets .item-tile[data-id]:not([hidden])").count() >= 1);
  await L.click("#tab-godrolls"); await L.click("[data-chase-show]");
  check("god rolls: Show copies searches Gear for it", await L.isVisible("#view-gear") && /^name:"/.test(await L.inputValue("#locker-search")) && await L.locator("#buckets .item-tile[data-id]:not([hidden])").count() >= 1);
  // Filters: Type and Element out, the rest behind More filters, which counts what it hides.
  check("god rolls: More filters starts closed", await g.getAttribute("#more-btn", "aria-expanded") === "false" && await g.isHidden("#filter-more") && await g.isHidden("#clear-btn"));
  await g.click("#more-btn"); await g.click("#build-chips .chip >> nth=0"); await g.click("#more-btn");
  check("god rolls: closed, it counts the filters inside", /More filters \(1\)/.test(await g.textContent("#more-btn")) && await g.isVisible("#clear-btn"));
  await g.click("#clear-btn");
  check("god rolls: Clear resets and returns to search", await g.evaluate(() => document.activeElement.id === "search-input") && await g.textContent("#more-btn") === "More filters" && +(await g.textContent("#count-num")) >= 25);
  v = await axe(g); check("god rolls: the page passes axe signed in", !v.length, v.join(", "));
  // Perks are icons; the name shows on hover and focus (a tap focuses), Escape hides it, and it's the button's name.
  const perk = g.locator("#perks-blast-furnace .perk").nth(2), tip = perk.locator(".perk-tip");
  await g.click("#weapon-blast-furnace .weapon-head"); await perk.hover(); await g.waitForTimeout(250);
  const op = () => tip.evaluate(t => +getComputedStyle(t).opacity);
  // Tapping a perk opens Bungie's description and Clarity's notes (credited); tapping again closes it.
  const plug = await perk.getAttribute("data-plug");
  CLARITY_FIX.version += 10; CLARITY_FIX.perks[plug] = { hash: +plug, name: "Test", descriptions: { en: [{ linesContent: [{ text: "Stacks 3 times." }] }] } };
  await perk.click(); await g.waitForSelector("#perkinfo-blast-furnace .clarity", { timeout: 30000 }).catch(() => {});
  check("god rolls: tapping a perk shows its description and Clarity's notes, credited", await g.isVisible("#perkinfo-blast-furnace") && /Stacks 3 times/.test(await g.textContent("#perkinfo-blast-furnace")) &&
    await g.locator('#perkinfo-blast-furnace a[href="https://d2clarity.com/discord"]').count() === 1 && await perk.getAttribute("aria-pressed") === "true");
  await perk.click();
  check("god rolls: tapping it again closes it", await g.isHidden("#perkinfo-blast-furnace") && await perk.getAttribute("aria-pressed") === "false");
  check("god rolls: a perk's name shows on hover", await op() === 1 && (await tip.textContent()).length > 2);
  // Waits for the tooltip's fade to settle instead of a fixed pause (newer Chromium can lag a frame).
  const settle = want => tip.evaluate((t, w) => new Promise(r => { const end = Date.now() + 2000; (function poll(){ const o = +getComputedStyle(t).opacity; if (o === w || Date.now() > end) r(o); else requestAnimationFrame(poll); })(); }), want);
  await g.mouse.move(0, 0); await perk.focus();
  const shown = await settle(1); await g.keyboard.press("Escape"); const hidden = await settle(0);
  check("god rolls: …and on focus, and Escape hides it", shown === 1 && hidden === 0, "focus " + shown + ", after Escape " + hidden);
  check("god rolls: the perk's name is its accessible name", (await perk.evaluate(b => b.textContent)).trim() === (await tip.textContent()).trim());
  check("god rolls: no script errors", !g.errors.length && !L.errors.length, g.errors.concat(L.errors).join("; "));
  await g.context_.close();
  // rallyflag.gg: the same Locker bits as dev since launch.
  const prod = await open({ real: true, url: "https://rallyflag.gg/god-rolls.html", ready: "#weapon-grid .weapon-card" });
  await prod.waitForTimeout(6000);
  check("god rolls (rallyflag.gg): the Locker line shows there too", await prod.evaluate(() => rallyFlagHasLocker()) === true && await prod.isVisible("#owned-auth-row") && !prod.errors.length, prod.errors.join("; "));
  await prod.context_.close();
  // Phone: the Locker's views sit behind one switcher that names this one; the page's Type row swipes instead of wrapping.
  const P = await open({ width: 360, touch: true, hash: "#godrolls" });
  check("god rolls (phone): the Locker's switcher shows God Rolls, the six tabs folded away", /God Rolls/.test(await P.textContent("#view-switch")) && await P.isHidden("#view-tabs"));
  await P.goto(BASE + "god-rolls.html"); await P.waitForSelector("#type-chips .chip", { timeout: 60000 }); await P.waitForTimeout(2500);
  check("god rolls (phone): Type is one swipeable row and the weapons start within two screens", await P.evaluate(() => { const c = document.getElementById("type-chips"); return c.scrollWidth > c.clientWidth && c.getBoundingClientRect().height < 50 && document.getElementById("weapon-grid").getBoundingClientRect().top < 1000 && document.documentElement.scrollWidth <= innerWidth; }));
  await P.context_.close();
});

// ---------- 8. Bungie maintenance ----------
await section("Maintenance", async () => {
  const p = await open({ real: true, down: true });
  await p.waitForTimeout(2500);
  check("maintenance: the Locker explains instead of hanging", /down for maintenance/.test(await p.textContent("#locker-status")), await p.textContent("#locker-status"));
  check("maintenance: the site-wide notice shows", await p.locator("#bungie-maintenance").count() === 1);
  await p.context_.close();
});

await browser.close();
const failed = results.filter(r => !r.ok);
console.log("\n" + (results.length - failed.length) + "/" + results.length + " Locker checks passed");
process.exit(failed.length ? 1 : 0);
