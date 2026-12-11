/* ============================================================
   Rally Flag Wrapped (wrapped.html): any player's year in Destiny 2,
   from Bungie's public stats, as a page of panels and a share card.

   The numbers come from assets/wrapped-core.js (shared with the Discord
   bot's /wrapped, so both say the same thing). Two stages: the activity
   history first (every activity for the hours, then raids, dungeons,
   Crucible, Trials, Iron Banner on their own: a few
   seconds), drawn at once; then every clear's carnage report (low-man,
   flawless, fastest, teammates, weapons), cached in IndexedDB because a
   finished run never changes.

   The anonymous tally: the year's six headline numbers go to the sync
   Worker (tools/sync-worker, POST /wrapped/tally) under a hash of the
   account, and come back as "more raid clears than X% of players looked
   up on Rally Flag Wrapped" (shown from 30 players up).

   The share card is drawn on a canvas from the theme's colours and the
   favourite raid's art tint (no outside images, so it can be saved).
   URL: wrapped.html?p=<membershipType>-<membershipId>[&y=<year>].
   ============================================================ */
(function(){
  const BUNGIE = "https://www.bungie.net";
  const STATS = "https://stats.bungie.net/Platform";
  const TALLY_URL = "https://rallyflag-sync.rallyflag.workers.dev/wrapped/tally";
  const API_KEY = window.RallyFlagAPI.BUNGIE_API_KEY;
  const RECENT_KEY = "rallyflag_wrapped_recent";
  const W = window.RallyFlagWrapped;
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const n = x => Number(x || 0).toLocaleString("en-US");
  const plural = (x, one, many) => n(x) + " " + (x === 1 ? one : many);
  const wait = ms => new Promise(r => setTimeout(r, ms));

  // The year: ?y=, else this one (the first two weeks of January still show last year).
  const NOW = new Date();
  const DEFAULT_YEAR = NOW.getUTCMonth() === 0 && NOW.getUTCDate() < 15 ? NOW.getUTCFullYear() - 1 : NOW.getUTCFullYear();
  const yearParam = +new URLSearchParams(location.search).get("y");
  const YEAR = yearParam >= 2017 && yearParam <= NOW.getUTCFullYear() ? yearParam : DEFAULT_YEAR;

  async function api(path, body, host){
    for (let tries = 0; ; tries++){
      const res = await fetch((host || BUNGIE + "/Platform") + path, body ? { method: "POST", headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" }, body: JSON.stringify(body) } : { headers: { "X-API-Key": API_KEY } });
      const j = await res.json().catch(() => ({}));
      if (j.ErrorStatus === "SystemDisabled") throw new Error("Bungie's servers are down for maintenance");
      if ((res.status === 429 || j.ThrottleSeconds > 0) && tries < 4){ await wait(Math.max(1, j.ThrottleSeconds || 2) * 1000 * (tries + 1)); continue; }
      if (j.ErrorCode !== 1) throw new Error(j.Message || "HTTP " + res.status);
      return j.Response;
    }
  }

  // ---------------- carnage report cache ----------------
  let dbJob = null;
  const db = () => dbJob || (dbJob = new Promise((resolve, reject) => {
    // Version 2 starts the store afresh: version 1 kept only the first player's weapons.
    const req = indexedDB.open("rallyflag-wrapped", 2);
    req.onupgradeneeded = () => { const d = req.result; if (d.objectStoreNames.contains("pgcr")) d.deleteObjectStore("pgcr"); d.createObjectStore("pgcr"); };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  }).catch(() => null));
  const cache = {
    async get(id){ const d = await db(); if (!d) return null; return new Promise(r => { try { const q = d.transaction("pgcr").objectStore("pgcr").get(id); q.onsuccess = () => r(q.result || null); q.onerror = () => r(null); } catch (e){ r(null); } }); },
    async put(id, v){ const d = await db(); if (!d) return; try { d.transaction("pgcr", "readwrite").objectStore("pgcr").put(v, id); } catch (e){} }
  };

  // ---------------- finding a player ----------------
  const pick = list => window.rallyFlagPickMembershipNow(list), pickLive = list => window.rallyFlagPickMembership(list, api);
  async function findExact(text){
    const m = /^(.+)#(\d{1,4})$/.exec(text.trim());
    if (!m) return null;
    const list = await api("/Destiny2/SearchDestinyPlayerByBungieName/-1/", { displayName: m[1].trim(), displayNameCode: +m[2] });
    return list && list.length ? pickLive(list) : null;
  }
  let suggestJob = 0;
  async function suggest(text){
    const job = ++suggestJob, box = $("wr-suggest");
    const prefix = text.trim().replace(/#.*$/, "");
    if (prefix.length < 2 || /#\d{1,4}$/.test(text.trim())){ box.hidden = true; box.innerHTML = ""; return; }
    let found = [];
    try { found = ((await api("/User/Search/GlobalName/0/", { displayNamePrefix: prefix })).searchResults || []).filter(x => (x.destinyMemberships || []).length).slice(0, 8); }
    catch (e){ found = []; }
    if (job !== suggestJob) return;
    box.innerHTML = found.map(x => { const m = pick(x.destinyMemberships), name = x.bungieGlobalDisplayName + "#" + String(x.bungieGlobalDisplayNameCode).padStart(4, "0");
      return '<li><button type="button" class="wr-chip" data-p="' + m.membershipType + "-" + m.membershipId + '"' + window.rallyFlagMembershipChoice(x.destinyMemberships) + ' data-name="' + esc(name) + '">' + esc(name) + "</button></li>"; }).join("");
    box.hidden = !found.length;
  }
  async function nameOf(type, id){
    try {
      const p = await api("/Destiny2/" + type + "/Profile/" + id + "/?components=100");
      const u = (p && p.profile && p.profile.data && p.profile.data.userInfo) || {};
      return u.bungieGlobalDisplayName ? u.bungieGlobalDisplayName + "#" + String(u.bungieGlobalDisplayNameCode || 0).padStart(4, "0") : u.displayName || "Guardian";
    } catch (e){ return "Guardian"; }
  }

  // ---------------- the tally ----------------
  async function tally(r){
    try {
      const res = await fetch(TALLY_URL, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(Object.assign({ year: r.year, type: +r.player.type, id: String(r.player.id) }, W.tallyOf(r))) });
      return res.ok ? await res.json() : null;
    } catch (e){ return null; }
  }

  // ---------------- drawing the page ----------------
  const ACT = (() => { const a = window.ActivityIndex || { raids: [], dungeons: [] }, m = {}; for (const x of a.raids) m[x.slug] = Object.assign({ kind: "raid" }, x); for (const x of a.dungeons) m[x.slug] = Object.assign({ kind: "dungeon" }, x); return m; })();
  const NAMES = Object.fromEntries(Object.values(ACT).map(a => [a.slug, a.name]));
  const fmtDur = s => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = Math.round(s % 60); return h ? h + "h " + String(m).padStart(2, "0") + "m" : m + ":" + String(sec).padStart(2, "0"); };
  const fmtDate = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

  function say(html){
    $("wr-out").innerHTML = html;
    const live = $("wr-live"); live.textContent = ""; setTimeout(() => { live.textContent = $("wr-out").textContent; }, 50);
  }
  function progress(text){ const el = $("wr-progress"); if (el) el.textContent = text; }

  // "More raid clears than 87% of players…": only from half up (a low number reads as a put-down).
  function ahead(t, k){
    return t && t.percent && t.percent[k] >= 50 ? '<p class="wr-ahead">More than <b>' + t.percent[k] + "%</b> of players looked up on Rally Flag Wrapped</p>" : "";
  }

  function topList(list, total){
    const max = Math.max(1, ...list.map(x => x.clears));
    return '<ol class="wr-bars">' + list.slice(0, 5).map(x => '<li><span class="wr-bar-name">' + (x.slug && ACT[x.slug] ? '<a href="' + window.rallyFlagGuideHref(ACT[x.slug].kind, x.slug) + '">' + esc(x.name) + "</a>" : esc(x.name)) + '</span><span class="wr-bar-n">' + n(x.clears) + '</span><span class="wr-bar" aria-hidden="true"><span style="width:' + Math.max(3, Math.round(x.clears / max * 100)) + '%"></span></span></li>').join("") + "</ol>" +
      (list.length > 5 ? '<p class="wr-note">and ' + plural(list.length - 5, "more", "more") + " (" + plural(total - list.slice(0, 5).reduce((a, x) => a + x.clears, 0), "clear", "clears") + ")</p>" : "");
  }

  function favouriteArt(r){
    const fav = [r.raids.favorite, r.dungeons.favorite].filter(Boolean).sort((a, b) => b.clears - a.clears)[0];
    return fav && fav.slug && ACT[fav.slug] ? ACT[fav.slug] : null;
  }

  function render(r, name, t){
    const art = favouriteArt(r);
    const stat = (label, value, id) => '<div class="wr-stat"' + (id ? ' id="' + id + '"' : "") + "><dt>" + label + "</dt><dd>" + value + "</dd></div>";
    const pvp = r.pvp, tr = r.trials, ib = r.ironBanner;
    const months = r.busiest.months || [], maxM = Math.max(1, ...months);
    let h = "";
    // The title card.
    h += '<section class="panel-card wr-hero" aria-labelledby="wr-name">' + (art ? '<div class="wr-hero-art">' + window.rallyFlagArtThumb(art, true) + "</div>" : "") +
      '<div class="wr-hero-body"><p class="wr-year">' + r.year + ' in Destiny 2</p><h2 id="wr-name" tabindex="-1">' + esc(name) + "</h2>" +
      '<p class="wr-title">' + esc(r.title.title) + "</p>" + (r.title.why ? '<p class="wr-why">' + esc(r.title.why) + "</p>" : "") +
      '<dl class="wr-stats">' + stat("Total hours played", n(r.hours)) + stat("Raid clears", n(r.raids.clears)) + stat("Dungeon clears", n(r.dungeons.clears)) + stat("Crucible matches", n(pvp.matches)) + "</dl>" +
      '<p class="wr-links"><a href="report.html?p=' + esc(r.player.type + "-" + r.player.id) + '">Full raid &amp; dungeon report</a> · <a href="pvp.html?p=' + esc(r.player.type + "-" + r.player.id) + '">Crucible &amp; Trials</a> · <a href="#wr-share">Share card</a></p></div></section>';

    h += '<div class="wr-grid">';
    // Raids and dungeons.
    for (const [key, label, tk] of [["raids", "Raids", "raidClears"], ["dungeons", "Dungeons", "dungeonClears"]]){
      const x = r[key];
      h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-' + key + '"><h2 class="wr-h" id="wr-h-' + key + '">' + label + "</h2>" +
        '<p class="wr-big"><b>' + n(x.clears) + "</b> " + (x.clears === 1 ? "clear" : "clears") + "</p>" + ahead(t, tk) +
        (x.clears ? '<p class="wr-sub">' + plural(x.hours, "hour", "hours") + " · " + plural(x.distinct, label === "Raids" ? "raid" : "dungeon", label === "Raids" ? "raids" : "dungeons") + " · " + n(x.attempts) + " runs started</p>" + topList(x.byActivity, x.clears)
          : '<p class="wr-sub">None yet this year.</p>') + "</section>";
    }
    // When.
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-when"><h2 class="wr-h" id="wr-h-when">When you played</h2>' +
      '<p class="wr-big"><b>' + n(r.hours) + "</b> total hours played</p>" + ahead(t, "hours") +
      (r.hoursSplit ? (h => '<dl class="wr-split"><div><dt>PvE</dt><dd><b>' + n(h.pve) + "h</b> raids " + n(h.raids) + "h · dungeons " + n(h.dungeons) + "h · everything else " + n(h.otherPve) + "h</dd></div>" +
        "<div><dt>PvP</dt><dd><b>" + n(h.pvp) + "h</b> Crucible, Trials " + n(h.trials) + "h · Iron Banner " + n(h.ironBanner) + "h</dd></div></dl>")(r.hoursSplit) : "") +
      (r.busiest.month ? '<p class="wr-sub">Busiest month <b>' + r.busiest.month + "</b> (" + n(r.busiest.monthHours) + "h) · favourite day <b>" + r.busiest.day + "</b>" +
        (r.busiest.longestDay ? " · longest day " + fmtDate(r.busiest.longestDay) + " (" + r.busiest.longestDayHours + "h)" : "") + "</p>" : "") +
      (months.length ? '<ol class="wr-months" aria-label="Hours by month">' + months.map((x, i) => '<li style="--h:' + Math.round(x / maxM * 100) + '%"><span class="wr-month-bar" aria-hidden="true"></span><span class="wr-month">' + W.MONTHS[i].slice(0, 1) + '<span class="sr-only">' + W.MONTHS[i].slice(1) + ": " + plural(x, "hour", "hours") + "</span></span></li>").join("") + "</ol>" : "") +
      '<p class="wr-note">Time in activities, as Bungie records it: orbit, the Tower and loading screens aren\'t counted. PvP is every Crucible match, Trials and Iron Banner included; everything else is PvE.</p>' +
      (r.firstClear ? '<p class="wr-note">First clear of the year: ' + esc(r.firstClear.name) + " on " + new Date(r.firstClear.t).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" }) + ".</p>" : "") + "</section>";
    // PvP.
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-pvp"><h2 class="wr-h" id="wr-h-pvp">Crucible</h2>' +
      (pvp.matches ? '<p class="wr-big"><b>' + pvp.kd.toFixed(2) + "</b> K/D</p>" + ahead(t, "pvpKd") +
        '<p class="wr-sub">' + plural(pvp.matches, "match", "matches") + " · " + plural(pvp.wins, "win", "wins") + " · " + n(pvp.kills) + " kills · best game " + plural(pvp.bestKills, "kill", "kills") + "</p>" +
        '<dl class="wr-stats small">' + stat("Trials wins", n(tr.wins)) + stat("Trials K/D", tr.matches ? tr.kd.toFixed(2) : "–") + stat("Iron Banner wins", n(ib.wins)) + stat("Iron Banner K/D", ib.matches ? ib.kd.toFixed(2) : "–") + "</dl>" + ahead(t, "trialsWins").replace("More than", "Trials wins: more than")
        : '<p class="wr-sub">No Crucible matches this year.</p>') + "</section>";
    h += "</div>";

    // Filled by the second stage.
    h += '<div id="wr-full"><section class="panel-card wr-panel wr-wait"><h2 class="wr-h">Low-man, flawless and your fireteam</h2><p class="wr-sub" id="wr-progress">Reading every clear\'s carnage report…</p></section></div>';

    // The share card.
    h += '<section class="panel-card wr-panel wr-share" id="wr-share" aria-labelledby="wr-h-share"><h2 class="wr-h" id="wr-h-share">Share card</h2>' +
      // A scroll-snap row of the card in every theme: the one in the middle full size, its neighbours
      // peeking at the edges, smaller and faded (scroll-driven, CSS; see wrapped.html).
      '<div class="wr-share-body"><div class="wr-track" id="wr-track" tabindex="0" role="group" aria-roledescription="carousel" aria-label="Share card in each theme (scroll sideways)">' +
      // Copies of the last two cards before the first and the first two after the last, so the row
      // wraps around: landing on a copy swaps to the real card, which looks the same.
      LOOP.map((i, k) => '<canvas class="wr-card" data-card="' + i + '"' + (k >= COPIES && k < COPIES + NT ? ' role="img" aria-label="' + CARD_THEMES[i].name + '"' : ' data-copy aria-hidden="true"') + "></canvas>").join("") + "</div>" +
      '<p class="wr-theme-name" id="wr-theme-name" aria-live="polite"></p>' +
      '<div class="wr-pager"><button type="button" class="wr-arrow" data-step="-1" aria-label="Previous theme"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>' +
      '<div class="wr-dots">' + CARD_THEMES.map((th, i) => '<button type="button" data-theme-i="' + i + '" style="--dot:' + th.accent + '" aria-label="' + th.name + '"></button>').join("") + "</div>" +
      '<button type="button" class="wr-arrow" data-step="1" aria-label="Next theme"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button></div>' +
      '<div class="wr-seg" role="radiogroup" aria-label="Card shape"><button type="button" role="radio" aria-checked="true" data-shape="story">Story</button><button type="button" role="radio" aria-checked="false" data-shape="square">Square</button></div>' +
      '<div class="wr-actions"><button type="button" class="wr-btn" id="wr-save">Save image</button><button type="button" class="wr-btn ghost" id="wr-send" hidden>Share…</button><button type="button" class="wr-btn ghost" id="wr-copy">Copy link</button></div>' +
      '<p class="wr-sub" id="wr-share-msg" aria-live="polite"></p></div></section>';

    h += '<p class="wr-foot">From Bungie\'s public stats for ' + r.year + ". Percentages compare you with other players looked up here; no names are kept.</p>";
    $("wr-out").innerHTML = h;
    window.rallyFlagAccounts($("wr-name"), r.player.type + "-" + r.player.id, api);
    const live = $("wr-live"); live.textContent = ""; setTimeout(() => { live.textContent = name + ": " + r.title.title + ". " + plural(r.raids.clears, "raid clear", "raid clears") + ", " + plural(r.dungeons.clears, "dungeon clear", "dungeon clears") + ", " + plural(r.hours, "hour", "hours") + "."; }, 50);
  }

  function renderFull(r){
    const box = $("wr-full");
    if (!box) return;
    const badges = b => Object.entries(b).sort((a, c) => c[1] - a[1]).map(([k, c]) => '<span class="wr-badge">' + esc(k) + (c > 1 ? ' <span class="wr-badge-n">×' + c + '</span><span class="sr-only"> (' + c + " clears)</span>" : "") + "</span>").join(" ");
    const linkTo = (kind, slug, name) => slug && ACT[slug] ? '<a href="' + window.rallyFlagGuideHref(kind, slug) + '">' + esc(name) + "</a>" : esc(name);
    let h = '<div class="wr-grid">';
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-low"><h2 class="wr-h" id="wr-h-low">Low-man &amp; flawless</h2>' +
      '<p class="wr-big"><b>' + n(r.lowman.total) + "</b> low-man " + (r.lowman.total === 1 ? "clear" : "clears") + '</p><p class="wr-sub">' + plural(r.flawless.total, "flawless clear", "flawless clears") + " (nobody died)</p>" +
      (r.lowman.byActivity.length ? '<ul class="wr-rows">' + r.lowman.byActivity.sort((a, b) => Object.values(b.badges).reduce((x, y) => x + y, 0) - Object.values(a.badges).reduce((x, y) => x + y, 0)).map(a => "<li><span>" + linkTo(a.kind, a.slug, a.name) + '</span><span class="wr-badges">' + badges(a.badges) + "</span></li>").join("") + "</ul>"
        : '<p class="wr-note">Counted like d2lowman.report: a solo dungeon, or a raid with three players or fewer (four in Salvation\'s Edge).</p>') + "</section>";
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-fast"><h2 class="wr-h" id="wr-h-fast">Fastest full clears</h2>' +
      (r.fastest.length ? '<ul class="wr-rows">' + r.fastest.filter(f => f.kind === "raid").slice(0, 5).concat(r.fastest.filter(f => f.kind === "dungeon").slice(0, 5)).map(f => "<li><span>" + linkTo(f.kind, f.slug, f.name) + '</span><b class="wr-time">' + fmtDur(f.dur) + "</b></li>").join("") + "</ul>" : '<p class="wr-sub">No full clears this year.</p>') + "</section>";
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-team"><h2 class="wr-h" id="wr-h-team">Favourite fireteam</h2>' +
      (r.teammates.length ? '<p class="wr-sub">' + plural(r.teammateCount, "different player", "different players") + " in your raids, dungeons" + (r.pvpSampled ? " and PvP matches" : "") + "</p>" + '<ol class="wr-rows">' + r.teammates.map(m => '<li><a href="wrapped.html?p=' + esc(m.type + "-" + m.id) + (YEAR !== DEFAULT_YEAR ? "&y=" + YEAR : "") + '">' + esc(m.name) + '</a><span class="wr-dim">' + [m.clears ? plural(m.clears, "clear", "clears") : "", m.matches ? plural(m.matches, "match", "matches") : ""].filter(Boolean).join(" · ") + " together</span></li>").join("") + "</ol>"
        : '<p class="wr-sub">Solo all year.</p>') + "</section>";
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-guns"><h2 class="wr-h" id="wr-h-guns">Top weapons</h2>' +
      (r.weapons.length ? '<ol class="wr-rows wr-guns">' + r.weapons.map(w => "<li><span>" + (w.icon ? '<img src="' + BUNGIE + esc(w.icon) + '" alt="" width="32" height="32">' : "") + esc(w.name) + '</span><span class="wr-dim">' + n(w.kills) + " kills</span></li>").join("") + "</ol>" +
        '<p class="wr-note">Kills in every activity this year: raids, dungeons, strikes, the Crucible and the rest' + (r.weaponsSampled < r.activitiesCounted ? " (your latest " + n(r.weaponsSampled) + " of " + n(r.activitiesCounted) + ")" : "") + ".</p>"
        : '<p class="wr-sub">No weapon kills this year.</p>') + "</section>";
    h += "</div>";
    box.innerHTML = h;
    // The title can change once low-man runs are counted ("Low-man Specialist").
    const ti = document.querySelector(".wr-title"), why = document.querySelector(".wr-why");
    if (ti) ti.textContent = r.title.title;
    if (why) why.textContent = r.title.why; else if (ti && r.title.why) ti.insertAdjacentHTML("afterend", '<p class="wr-why">' + esc(r.title.why) + "</p>");
  }

  // ---------------- the share card ----------------
  // The card in each of the site's themes (dark values from theme.css): accent, glow, a second
  // nebula colour and the background. The carousel starts on Solar, whatever the site theme (owner, 2026-12-04).
  const CARD_THEMES = [
    ["solar", "Solar", "#ff8f3f", "rgba(255,143,63,0.4)", "#ffd27a"], ["void", "Void", "#b56bff", "rgba(181,107,255,0.4)", "#e3c2ff"],
    ["arc", "Arc", "#3fd6ff", "rgba(63,214,255,0.4)", "#bff2ff"], ["stasis", "Stasis", "#7fb9ff", "rgba(127,185,255,0.4)", "#e4f1ff"],
    ["strand", "Strand", "#3ddc84", "rgba(61,220,132,0.4)", "#b3ffd6"], ["prismatic", "Prismatic", "#ff6fd5", "rgba(255,111,213,0.4)", "#3fd6ff"],
    ["cosmic", "Cosmic", "#7aa2ff", "rgba(139,92,246,0.5)", "#8b5cf6", "#05060f"], ["aurora", "Aurora", "#3ee6c1", "rgba(62,230,193,0.42)", "#ec4899", "#04100f"],
    ["eclipse", "Eclipse", "#ffb347", "rgba(255,120,60,0.45)", "#dc2626", "#0c0505"]
  ].map(([id, name, accent, glow, second, bg]) => ({ id, name, accent, glow, second, bg: bg || "#07080a" }));
  let themeI = 0; // Solar
  let shape = "story", cardData = null;
  // The row: [7, 8, 0 … 8, 0, 1]; positions 2-10 are the real cards.
  const COPIES = 2, NT = CARD_THEMES.length;
  const LOOP = Array.from({ length: NT + 2 * COPIES }, (_, k) => (k - COPIES + NT) % NT);
  let pos = COPIES + themeI;
  const smooth = () => matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  const leftOf = (track, card) => card.offsetLeft - (track.clientWidth - card.offsetWidth) / 2;
  // Scroll the card at row position k to the middle.
  function goToPos(k, behavior){
    const track = $("wr-track"), card = track && track.children[Math.max(0, Math.min(track.children.length - 1, k))];
    if (card) track.scrollTo({ left: leftOf(track, card), behavior: behavior || smooth() });
  }
  // A theme's real card (the dots, a resize, a new shape).
  const goTo = (i, behavior) => goToPos(COPIES + (i + NT) % NT, behavior);
  // Which card is in the middle: the label, the dots, and the card Save uses.
  function settle(){
    const track = $("wr-track");
    if (!track) return;
    const mid = track.scrollLeft + track.clientWidth / 2;
    let best = 0, dist = Infinity;
    [...track.children].forEach((c, k) => { const d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid); if (d < dist){ dist = d; best = k; } });
    pos = best; themeI = LOOP[best];
    [...track.children].forEach((c, k) => c.classList.toggle("is-current", k === best));
    $("wr-theme-name").textContent = CARD_THEMES[themeI].name + " · " + (themeI + 1) + " of " + NT;
    for (const d of document.querySelectorAll("[data-theme-i]")) d.setAttribute("aria-current", String(+d.dataset.themeI === themeI));
  }
  // Once the row stops on a copy, jump (instantly, it looks the same) to the real card.
  function wrap(){
    const track = $("wr-track");
    if (!track) return;
    settle();
    if (pos < COPIES || pos >= COPIES + NT){ goToPos(COPIES + themeI, "instant"); settle(); }
  }
  // Every card at half size on screen (plenty for a ~280px card); Save draws the chosen one full size.
  async function drawCard(){
    if (!cardData) return;
    const track = $("wr-track");
    if (!track) return;
    try { await Promise.all(["700 100px Oswald", "600 100px Oswald", "500 40px Barlow", "600 40px Barlow", "500 30px 'JetBrains Mono'"].map(f => document.fonts.load(f))); } catch (e){}
    track.classList.toggle("square", shape === "square");
    [...track.children].forEach((cv, k) => paint(cv, LOOP[k], 0.5));
    // Keep the same theme in the middle (the cards change size with the shape).
    goTo(themeI, "auto");
    settle();
  }
  // Colour helpers: a hex colour with alpha, and dark or white ink for text on a fill.
  const rgba = (hex, a) => { const x = parseInt(hex.slice(1), 16); return "rgba(" + (x >> 16) + "," + (x >> 8 & 255) + "," + (x & 255) + "," + a + ")"; };
  const ink = hex => { const x = parseInt(hex.slice(1), 16), c = [x >> 16, x >> 8 & 255, x & 255].map(u => (u /= 255) <= 0.03928 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] > 0.22 ? "#0b0b10" : "#ffffff"; };
  // Film grain, made once and laid over every card.
  let grainTile = null;
  const grain = () => { if (grainTile) return grainTile; const c = document.createElement("canvas"); c.width = c.height = 160; const x = c.getContext("2d"), d = x.createImageData(160, 160);
    for (let i = 0; i < d.data.length; i += 4){ const v = Math.random() * 255; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; } x.putImageData(d, 0, 0); return (grainTile = c); };
  const SPECTRUM = ["#ff6fd5", "#ff8f3f", "#ffd84a", "#3ddc84", "#3fd6ff", "#b56bff"];
  // Each theme's subclass motif, big and loud, mostly in the top of the card (a scrim calms the middle).
  const MOTIFS = {
    solar(g, W, H, A, B, rnd){ const cx = W * (0.7 + rnd() * 0.2), cy = H * 0.1, n = 22, R = Math.max(W, H) * 1.2;
      for (let i = 0; i < n; i++){ const a0 = i / n * Math.PI * 2, a1 = a0 + Math.PI / n; g.fillStyle = i % 2 ? rgba(B, 0.22) : rgba(A, 0.42); g.beginPath(); g.moveTo(cx, cy); g.arc(cx, cy, R, a0, a1); g.fill(); }
      const s = g.createRadialGradient(cx, cy, 0, cx, cy, 230); s.addColorStop(0, "#fff7d6"); s.addColorStop(0.45, B); s.addColorStop(1, A); g.fillStyle = s; g.beginPath(); g.arc(cx, cy, 200, 0, 7); g.fill(); },
    void(g, W, H, A, B, rnd){ const cx = W * (0.72 + rnd() * 0.15), cy = H * 0.13;
      for (let i = 12; i >= 1; i--){ g.lineWidth = 30; g.strokeStyle = i % 2 ? rgba(A, 0.75 - i * 0.04) : rgba(B, 0.5 - i * 0.03); g.beginPath(); g.ellipse(cx - i * 8, cy + i * 6, i * 62, i * 62, 0, 0, 7); g.stroke(); }
      g.fillStyle = "#050208"; g.shadowColor = A; g.shadowBlur = 80; g.beginPath(); g.arc(cx, cy, 70, 0, 7); g.fill(); g.shadowBlur = 0; },
    arc(g, W, H, A, B, rnd){ g.lineJoin = "miter"; g.shadowColor = A; g.shadowBlur = 40;
      for (let b = 0; b < 5; b++){ let x = W * (0.15 + b * 0.2 + rnd() * 0.08), y = -40; g.lineWidth = b % 2 ? 14 : 26; g.strokeStyle = b % 2 ? B : A; g.beginPath(); g.moveTo(x, y);
        for (let s = 0; s < 6; s++){ x += (s % 2 ? -1 : 1) * (60 + rnd() * 70); y += 70 + rnd() * 60; g.lineTo(x, y); } g.stroke(); }
      g.shadowBlur = 0; },
    stasis(g, W, H, A, B, rnd){ const shard = (cx, cy, n, sc) => { for (let i = 0; i < n; i++){ const a = rnd() * Math.PI * 2, L = (140 + rnd() * 320) * sc, w = 30 + rnd() * 50;
        g.fillStyle = rgba(i % 3 ? A : B, 0.35 + rnd() * 0.4); g.strokeStyle = "rgba(255,255,255,0.55)"; g.lineWidth = 3; g.beginPath(); g.moveTo(cx + Math.cos(a + 1.57) * w, cy + Math.sin(a + 1.57) * w);
        g.lineTo(cx + Math.cos(a) * L, cy + Math.sin(a) * L); g.lineTo(cx + Math.cos(a - 1.57) * w, cy + Math.sin(a - 1.57) * w); g.closePath(); g.fill(); g.stroke(); } };
      shard(W * 0.82, H * 0.1, 16, 1.2); shard(W * 0.08, H * 0.95, 10, 0.8); },
    strand(g, W, H, A, B, rnd){ g.lineCap = "round";
      for (let i = 0; i < 9; i++){ const y0 = H * (0.02 + rnd() * 0.3), y1 = H * (0.02 + rnd() * 0.3); g.lineWidth = 10 + (i % 3) * 8; g.strokeStyle = i % 2 ? rgba(B, 0.7) : rgba(A, 0.85);
        g.beginPath(); g.moveTo(-50, y0); g.bezierCurveTo(W * 0.3, y1 + 260, W * 0.7, y0 - 260, W + 50, y1); g.stroke(); } },
    prismatic(g, W, H, A, B, rnd){ g.save(); g.translate(W * 0.55, H * 0.1); g.rotate(-0.42 + rnd() * 0.1);
      SPECTRUM.forEach((c, i) => { g.fillStyle = rgba(c, 0.85); g.fillRect(-W * 1.5, -200 + i * 62, W * 3, 54); }); g.restore();
      g.save(); g.translate(W * 0.2, H * 0.97); g.rotate(-0.42); SPECTRUM.forEach((c, i) => { g.fillStyle = rgba(c, 0.5); g.fillRect(-W, -90 + i * 34, W * 2.5, 28); }); g.restore(); },
    cosmic(g, W, H, A, B, rnd){ const cx = W * 0.78, cy = H * 0.12;
      for (let i = 1; i <= 6; i++){ const rx = i * 95, ry = i * 38, t = rnd() * 6.28; g.save(); g.translate(cx, cy); g.rotate(-0.35); g.strokeStyle = rgba(i % 2 ? A : B, 0.7); g.lineWidth = 4; g.beginPath(); g.ellipse(0, 0, rx, ry, 0, 0, 7); g.stroke();
        g.fillStyle = i % 2 ? B : A; g.beginPath(); g.arc(Math.cos(t) * rx, Math.sin(t) * ry, 10 + rnd() * 22, 0, 7); g.fill(); g.restore(); }
      const p = g.createRadialGradient(cx - 30, cy - 30, 10, cx, cy, 110); p.addColorStop(0, "#ffffff"); p.addColorStop(0.3, A); p.addColorStop(1, B); g.fillStyle = p; g.beginPath(); g.arc(cx, cy, 100, 0, 7); g.fill(); },
    aurora(g, W, H, A, B, rnd){ for (let i = 0; i < 6; i++){ const base = H * (0.04 + i * 0.045), amp = 60 + rnd() * 80, f = 1.5 + rnd() * 2, ph = rnd() * 6;
        const gr = g.createLinearGradient(0, base - amp, 0, base + 260); gr.addColorStop(0, rgba(i % 2 ? B : A, 0.8)); gr.addColorStop(1, rgba(i % 2 ? B : A, 0)); g.fillStyle = gr; g.beginPath(); g.moveTo(0, base + 260);
        for (let x = 0; x <= W; x += 20) g.lineTo(x, base + Math.sin(x / W * f * 6.28 + ph) * amp); g.lineTo(W, base + 260); g.closePath(); g.fill(); } },
    eclipse(g, W, H, A, B, rnd){ const cx = W * (0.7 + rnd() * 0.12), cy = H * 0.12, R = 230;
      const c = g.createRadialGradient(cx, cy, R * 0.9, cx, cy, R * 2.4); c.addColorStop(0, "#fff1c9"); c.addColorStop(0.12, A); c.addColorStop(0.45, rgba(B, 0.5)); c.addColorStop(1, rgba(B, 0)); g.fillStyle = c; g.fillRect(0, 0, W, H * 0.5);
      g.strokeStyle = rgba(A, 0.8); g.lineWidth = 6; for (let i = 0; i < 14; i++){ const a = rnd() * 6.28, l = R * (1.2 + rnd() * 0.9); g.beginPath(); g.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.lineTo(cx + Math.cos(a) * l, cy + Math.sin(a) * l); g.stroke(); }
      g.fillStyle = "#050303"; g.beginPath(); g.arc(cx, cy, R, 0, 7); g.fill(); }
  };
  function paint(cv, ti, k){
    const { r, name, t } = cardData;
    const S = shape === "story", Wd = 1080, Ht = S ? 1920 : 1080;
    cv.width = Wd * k; cv.height = Ht * k;
    const g = cv.getContext("2d");
    g.scale(k, k);
    // Dark in every mode (a share card leaves the site), in this card's theme, loud.
    const th = CARD_THEMES[ti], A = th.accent, B = th.second;
    let seed = 0; for (const c of String(r.player.id).slice(-9)) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    g.fillStyle = th.bg; g.fillRect(0, 0, Wd, Ht);
    const wash = g.createLinearGradient(0, 0, Wd * 0.4, Ht); wash.addColorStop(0, rgba(A, 0.38)); wash.addColorStop(0.5, rgba(A, 0.06)); wash.addColorStop(1, rgba(B, 0.32)); g.fillStyle = wash; g.fillRect(0, 0, Wd, Ht);
    for (let i = 0; i < (S ? 120 : 80); i++){ g.globalAlpha = 0.2 + rnd() * 0.6; g.fillStyle = "#fff"; g.beginPath(); g.arc(rnd() * Wd, rnd() * Ht, rnd() * 2.2 + 0.4, 0, 7); g.fill(); }
    g.globalAlpha = 1;
    g.save(); (MOTIFS[th.id] || MOTIFS.solar)(g, Wd, Ht, A, B, rnd); g.restore();
    // Calm the middle so the numbers read.
    const top = Ht * (S ? 0.3 : 0.36), scrim = g.createLinearGradient(0, top, 0, Ht);
    scrim.addColorStop(0, rgba(th.bg, 0)); scrim.addColorStop(0.18, rgba(th.bg, 0.82)); scrim.addColorStop(0.85, rgba(th.bg, 0.82)); scrim.addColorStop(1, rgba(th.bg, 0.4));
    g.fillStyle = scrim; g.fillRect(0, top, Wd, Ht - top);
    g.save(); g.globalAlpha = 0.07; g.fillStyle = g.createPattern(grain(), "repeat"); g.fillRect(0, 0, Wd, Ht); g.restore();

    const fit = (text, font, size, max) => { let s = size; do { g.font = font.replace("{}", s + "px"); s -= 2; } while (g.measureText(text).width > max && s > 20); return g.font; };
    const text = (str, x, y, font, size, col, max, align) => { g.textAlign = align || "left"; g.fillStyle = col; g.font = fit(str, font, size, max || Wd - 160); g.fillText(str, x, y); };
    // Big type with stacked outline copies behind it (the "echo").
    const echo = (str, x, y, size, max, col, copies, dy) => { g.textAlign = "left"; g.font = fit(str, "700 {} Oswald, sans-serif", size, max); g.lineJoin = "round";
      for (let i = copies; i >= 1; i--){ g.globalAlpha = 1 - i / (copies + 1) * 0.8; g.lineWidth = 4; g.strokeStyle = col; g.strokeText(str, x, y + i * dy); }
      g.globalAlpha = 1; g.lineWidth = 10; g.strokeStyle = th.bg; g.strokeText(str, x, y); g.fillStyle = "#ffffff"; g.fillText(str, x, y); };
    const round = (x, y, w, h, rad) => { g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, rad) : g.rect(x, y, w, h); };
    const M = 72, wide = Wd - 2 * M;

    // Wordmark: the year as a huge outline, WRAPPED filled over its foot.
    let y = S ? 300 : 230;
    g.textAlign = "left"; g.font = fit(String(r.year), "700 {} Oswald, sans-serif", S ? 330 : 250, wide); g.lineWidth = 6; g.lineJoin = "round"; g.strokeStyle = "rgba(255,255,255,0.9)"; g.strokeText(String(r.year), M - 6, y);
    text("RALLY FLAG", Wd - M, S ? 92 : 74, "700 {} Oswald, sans-serif", S ? 34 : 28, "#ffffff", 400, "right");
    y += S ? 120 : 84;
    echo("WRAPPED", M, y, S ? 200 : 140, wide, A, 4, S ? 12 : 9);
    // Name, then the title on a tilted sticker with a hard shadow.
    y += S ? 120 : 92;
    text(name, M, y, "600 {} Oswald, sans-serif", S ? 68 : 54, "#ffffff", wide);
    y += S ? 60 : 44;
    const tt = r.title.title.toUpperCase(); g.font = fit(tt, "700 {} Oswald, sans-serif", S ? 72 : 56, wide - 80);
    const tw = g.measureText(tt).width + (S ? 64 : 48), thh = S ? 108 : 84;
    g.save(); g.translate(M + 6, y); g.rotate(-0.045);
    g.fillStyle = B; round(12, 12, tw, thh, thh / 2); g.fill();
    g.fillStyle = A; round(0, 0, tw, thh, thh / 2); g.fill();
    g.fillStyle = ink(A); g.textAlign = "left"; g.textBaseline = "middle"; g.fillText(tt, (S ? 32 : 24), thh / 2 + 3); g.textBaseline = "alphabetic"; g.restore();
    y += thh + (S ? 40 : 30);
    if (S && r.title.why){ text(r.title.why, M, y + 8, "500 {} Barlow, Arial, sans-serif", 36, "#d4d7de", wide); y += 30; }

    // Hero: total hours, huge, with PvE / PvP beside it.
    const hs = r.hoursSplit;
    y += S ? 230 : 170;
    echo(n(r.hours), M, y, S ? 260 : 190, S ? 560 : 430, B, 3, S ? 10 : 8);
    g.font = fit(n(r.hours), "700 {} Oswald, sans-serif", S ? 260 : 190, S ? 560 : 430); const hx = M + g.measureText(n(r.hours)).width + 36;
    text("TOTAL HOURS", hx, y - (S ? 150 : 110), "700 {} Oswald, sans-serif", S ? 44 : 34, A, Wd - M - hx);
    if (hs){ text("PvE " + n(hs.pve) + "h", hx, y - (S ? 80 : 58), "600 {} Barlow, Arial, sans-serif", S ? 40 : 30, "#ffffff", Wd - M - hx); text("PvP " + n(hs.pvp) + "h", hx, y - (S ? 22 : 14), "600 {} Barlow, Arial, sans-serif", S ? 40 : 30, "#ffffff", Wd - M - hx); }
    else text("played", hx, y - 22, "600 {} Barlow, Arial, sans-serif", S ? 40 : 30, "#ffffff", Wd - M - hx);

    // Tiles: loud fills, alternating.
    const lowman = r.lowman ? r.lowman.total : null;
    const cells = [["Raid clears", n(r.raids.clears)], ["Dungeon clears", n(r.dungeons.clears)]];
    if (lowman) cells.push(["Low-man clears", n(lowman)]);
    if (r.pvp.matches) cells.push(["Crucible K/D", r.pvp.kd.toFixed(2)]);
    if (r.trials.wins) cells.push(["Trials wins", n(r.trials.wins)]);
    if (r.pvp.matches) cells.push(["Crucible matches", n(r.pvp.matches)]);
    const shown = cells.slice(0, S ? 4 : 3), cols = S ? 2 : 3, gap = 22, tw2 = (wide - gap * (cols - 1)) / cols, th2 = S ? 200 : 170;
    const fills = [[A, ink(A)], ["#f5f5f7", "#0b0b10"], [B, ink(B)], [null, "#ffffff"]];
    y += S ? 60 : 44;
    shown.forEach(([label, value], i) => {
      const x = M + (i % cols) * (tw2 + gap), yy = y + Math.floor(i / cols) * (th2 + gap), [bg, fg] = fills[i % fills.length];
      if (bg){ g.fillStyle = bg; round(x, yy, tw2, th2, 28); g.fill(); } else { g.strokeStyle = A; g.lineWidth = 4; round(x + 2, yy + 2, tw2 - 4, th2 - 4, 26); g.stroke(); }
      text(value, x + 28, yy + (S ? 112 : 96), "700 {} Oswald, sans-serif", S ? 92 : 76, fg, tw2 - 56);
      text(label, x + 28, yy + (S ? 162 : 140), "600 {} Barlow, Arial, sans-serif", S ? 32 : 26, fg, tw2 - 56);
    });
    y += Math.ceil(shown.length / cols) * (th2 + gap);

    if (S){
      const lines = [];
      const fav = [r.raids.favorite, r.dungeons.favorite].filter(Boolean).sort((a, b) => b.clears - a.clears)[0];
      if (fav) lines.push(["Most played", fav.name + " · " + plural(fav.clears, "clear", "clears")]);
      if (r.teammates && r.teammates[0]) lines.push(["Favourite fireteam", r.teammates.slice(0, 2).map(m => m.name.replace(/#\d+$/, "")).join(" & ")]);
      if (r.weapons && r.weapons[0]) lines.push(["Top weapon", r.weapons[0].name + " · " + n(r.weapons[0].kills) + " kills"]);
      if (r.busiest.month) lines.push(["Busiest month", r.busiest.month + " · " + n(r.busiest.monthHours) + " hours"]);
      const best = t && t.percent ? [["raidClears", "raid clears"], ["dungeonClears", "dungeon clears"], ["hours", "hours played"], ["trialsWins", "Trials wins"], ["pvpKd", "Crucible K/D"]].filter(([k]) => t.percent[k] >= 50).sort((a, b) => t.percent[b[0]] - t.percent[a[0]])[0] : null;
      y += 44;
      // As many rows as fit above the tally line and the footer.
      const room = Ht - 170 - (best ? 110 : 0);
      for (const [label, value] of lines){
        if (y + 52 > room) break;
        text(label.toUpperCase(), M, y, "700 {} Oswald, sans-serif", 30, A);
        text(value, M, y + 52, "600 {} Barlow, Arial, sans-serif", 42, "#ffffff", wide);
        y += 116;
      }
      if (best){ g.fillStyle = rgba(A, 0.16); round(M, y - 18, wide, 76, 38); g.fill(); text("More " + best[1] + " than " + t.percent[best[0]] + "% of players looked up on Rally Flag", M + 30, y + 30, "600 {} Barlow, Arial, sans-serif", 30, "#ffffff", wide - 60); }
    }
    text("rallyflag.gg/wrapped", M, Ht - (S ? 80 : 60), "700 {} Oswald, sans-serif", S ? 42 : 34, "#ffffff");
    const all = [["Total hours played", n(r.hours)]].concat(shown);
    if (!cv.hasAttribute("data-copy")) cv.setAttribute("aria-label", "Share card, " + th.name + " theme: " + name + ", " + r.year + ". " + r.title.title + ". " + all.map(([l, v]) => l + " " + v).join(", ") + ".");
    return cv;
  }
  const fileName = () => "rally-flag-wrapped-" + cardData.r.year + "-" + cardData.name.replace(/#.*$/, "").replace(/[^\w-]+/g, "") + "-" + CARD_THEMES[themeI].id + (shape === "square" ? "-square" : "") + ".png";
  const blob = () => new Promise(res => paint(document.createElement("canvas"), themeI, 1).toBlob(res, "image/png"));
  async function save(){
    const b = await blob(); if (!b) return;
    const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = fileName();
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    $("wr-share-msg").textContent = "Saved " + fileName() + ".";
  }
  async function send(){
    const b = await blob(); if (!b) return;
    const file = new File([b], fileName(), { type: "image/png" });
    try { await navigator.share({ files: [file], title: "My " + cardData.r.year + " in Destiny 2", text: "My " + cardData.r.year + " in Destiny 2: " + pageLink() }); }
    catch (e){ if (e && e.name !== "AbortError") $("wr-share-msg").textContent = "Sharing didn't work here; save the image instead."; }
  }
  const pageLink = () => location.origin + location.pathname + "?p=" + cardData.r.player.type + "-" + cardData.r.player.id + (cardData.r.year !== DEFAULT_YEAR ? "&y=" + cardData.r.year : "");
  async function copyLink(){
    try { await navigator.clipboard.writeText(pageLink()); $("wr-share-msg").textContent = "Link copied."; window.rallyFlagPulse && window.rallyFlagPulse($("wr-copy")); }
    catch (e){ $("wr-share-msg").textContent = pageLink(); }
  }

  // ---------------- recent lookups ----------------
  function recent(){ try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch (e){ return []; } }
  function remember(name, p){
    const list = [{ name, p }].concat(recent().filter(x => x.p !== p)).slice(0, 6);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch (e){}
    renderRecent();
  }
  function renderRecent(){
    const list = recent();
    $("wr-recent").innerHTML = list.length ? '<span class="wr-recent-label">Recent</span>' + list.map(x => '<button type="button" class="wr-chip" data-p="' + esc(x.p) + '" data-name="' + esc(x.name) + '">' + esc(x.name) + "</button>").join("") : "";
  }

  // ---------------- flow ----------------
  let loading = 0;
  async function show(p, push, knownName){
    const m = /^(\d+)-(\d+)$/.exec(p || "");
    if (!m) return;
    const job = ++loading;
    suggestJob++;
    $("wr-suggest").hidden = true;
    say(window.rallyFlagSkeleton({ html: "Reading your " + YEAR + "…", grid: "wr-grid", cards: 4, art: false }));
    if (push) history.pushState({ p }, "", "?p=" + p + (YEAR !== DEFAULT_YEAR ? "&y=" + YEAR : ""));
    const status = text => { if (job !== loading) return; const s = $("wr-out").querySelector(".skel-text"); if (s) s.textContent = text; progress(text); };
    try {
      const namePromise = knownName ? Promise.resolve(knownName) : nameOf(m[1], m[2]);
      cardData = null;
      let quickDrawn = false, tallyJob = null;
      const onQuick = async q => {
        const name = await namePromise;
        if (job !== loading) return;
        tallyJob = tally(q);
        const t = await tallyJob;
        if (job !== loading) return;
        cardData = { r: q, name, t };
        render(q, name, t); quickDrawn = true; drawCard();
        remember(name, p);
        const h = $("wr-name"); if (h && push) h.focus();
      };
      const r = await W.compute({ type: m[1], id: m[2], year: YEAR, api: path => api(path), stats: path => api(path, null, STATS),
        raidActivities: window.RaidActivities, names: NAMES, full: true, cache, onProgress: status, onQuick: q => { onQuick(q); } });
      if (job !== loading) return;
      // Wait for the first stage's drawing (the tally answer) before filling in the rest.
      for (let i = 0; i < 100 && !quickDrawn; i++) await wait(50);
      if (!quickDrawn || job !== loading) return;
      cardData.r = r;
      renderFull(r); drawCard();
    } catch (e){
      if (job === loading) say('<p class="wr-status error">Couldn\'t load this player\'s year (' + esc(e.message) + ").</p>");
    }
  }
  async function submit(e){
    e.preventDefault();
    const text = $("wr-q").value.trim();
    if (!text) return;
    if (!/#\d{1,4}$/.test(text)){ suggest(text); say('<p class="wr-status">Add the 4-digit code after the name (Name#1234), or pick a match below the box.</p>'); return; }
    say('<p class="wr-status">Looking for ' + esc(text) + "…</p>");
    try {
      const m = await findExact(text);
      if (!m){ say('<p class="wr-status error">No Destiny player called ' + esc(text) + ". Check the name and the code.</p>"); return; }
      show(m.membershipType + "-" + m.membershipId, true);
    } catch (err){ say('<p class="wr-status error">The search didn\'t work (' + esc(err.message) + ").</p>"); }
  }
  async function mine(){
    try {
      const res = await RallyFlagAuth.authedFetch("/Platform/User/GetMembershipsForCurrentUser/"), j = await res.json();
      const list = (j.Response && j.Response.destinyMemberships) || [];
      const me = list.find(x => x.membershipId === j.Response.primaryMembershipId) || pick(list);
      if (me) show(me.membershipType + "-" + me.membershipId, true);
    } catch (e){ say('<p class="wr-status error">Couldn\'t find your account (' + esc(e.message) + ").</p>"); }
  }

  function start(){
    $("wr-heading").textContent = "Wrapped " + YEAR;
    renderRecent();
    const signedIn = window.RallyFlagAuth && RallyFlagAuth.isSignedIn();
    $("wr-mine").hidden = !signedIn;
    $("wr-form").addEventListener("submit", submit);
    let tm = 0;
    $("wr-q").addEventListener("input", e => { clearTimeout(tm); tm = setTimeout(() => suggest(e.target.value), 300); });
    $("wr-mine").addEventListener("click", mine);
    document.addEventListener("click", e => {
      const shapeBtn = e.target.closest("[data-shape]");
      if (shapeBtn){
        shape = shapeBtn.dataset.shape;
        for (const b of document.querySelectorAll("[data-shape]")) b.setAttribute("aria-checked", String(b === shapeBtn));
        drawCard(); return;
      }
      const step = e.target.closest("[data-step]");
      if (step) return void goToPos(pos + +step.dataset.step);
      const dot = e.target.closest("[data-theme-i]");
      if (dot) return void goTo(+dot.dataset.themeI);
      if (e.target.closest("#wr-save")) return void save();
      if (e.target.closest("#wr-send")) return void send();
      if (e.target.closest("#wr-copy")) return void copyLink();
      const b = e.target.closest(".wr-chip[data-p]");
      if (!b) return;
      $("wr-q").value = b.dataset.name;
      window.rallyFlagPickChip(b, api).then(p => show(p, true, b.dataset.name), () => show(b.dataset.p, true, b.dataset.name));
    });
    // Share… only where the browser can share an image (phones, mostly).
    new MutationObserver(() => {
      const s = $("wr-send");
      if (s && s.hidden && navigator.canShare && navigator.canShare({ files: [new File([""], "x.png", { type: "image/png" })] })) s.hidden = false;
    }).observe($("wr-out"), { childList: true });
    // Arrow keys move between the two card shapes (a radio group).
    document.addEventListener("keydown", e => {
      const b = e.target.closest && e.target.closest("[data-shape]");
      if (!b || !/^Arrow(Left|Right|Up|Down)$/.test(e.key)) return;
      e.preventDefault();
      const other = [...document.querySelectorAll("[data-shape]")].find(x => x !== b);
      other.focus(); other.click();
    });
    // The card in the middle follows the row's scroll (swipe, trackpad, arrow keys, the buttons).
    let raf = 0;
    let still = 0;
    document.addEventListener("scroll", e => {
      if (e.target.id !== "wr-track") return;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; settle(); });
      // Wrap once the scroll has come to rest (scrollend where supported, else a quiet moment).
      clearTimeout(still); if (!("onscrollend" in window)) still = setTimeout(wrap, 150);
    }, true);
    document.addEventListener("scrollend", e => { if (e.target.id === "wr-track") wrap(); }, true);
    // Clicking a card at the edge brings it to the middle.
    document.addEventListener("click", e => { const c = e.target.closest(".wr-card"); if (c && !c.classList.contains("is-current")) goToPos([...c.parentNode.children].indexOf(c)); });
    window.addEventListener("resize", () => { if ($("wr-track")) goTo(themeI, "auto"); });
    window.addEventListener("popstate", () => { const p = new URLSearchParams(location.search).get("p"); if (p) show(p, false); else $("wr-out").innerHTML = ""; });
    const p = new URLSearchParams(location.search).get("p");
    if (p) show(p, false);
    else if (signedIn) mine();
  }
  start();
})();
