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
    const req = indexedDB.open("rallyflag-wrapped", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("pgcr");
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  }).catch(() => null));
  const cache = {
    async get(id){ const d = await db(); if (!d) return null; return new Promise(r => { try { const q = d.transaction("pgcr").objectStore("pgcr").get(id); q.onsuccess = () => r(q.result || null); q.onerror = () => r(null); } catch (e){ r(null); } }); },
    async put(id, v){ const d = await db(); if (!d) return; try { d.transaction("pgcr", "readwrite").objectStore("pgcr").put(v, id); } catch (e){} }
  };

  // ---------------- finding a player ----------------
  const pick = list => list.find(m => m.crossSaveOverride && m.crossSaveOverride === m.membershipType) || list.find(m => !m.crossSaveOverride) || list[0];
  async function findExact(text){
    const m = /^(.+)#(\d{1,4})$/.exec(text.trim());
    if (!m) return null;
    const list = await api("/Destiny2/SearchDestinyPlayerByBungieName/-1/", { displayName: m[1].trim(), displayNameCode: +m[2] });
    return list && list.length ? pick(list) : null;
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
      return '<li><button type="button" class="wr-chip" data-p="' + m.membershipType + "-" + m.membershipId + '" data-name="' + esc(name) + '">' + esc(name) + "</button></li>"; }).join("");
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
      '<dl class="wr-stats">' + stat("Hours played", n(r.hours)) + stat("Raid clears", n(r.raids.clears)) + stat("Dungeon clears", n(r.dungeons.clears)) + stat("Crucible matches", n(pvp.matches)) + "</dl>" +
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
      '<p class="wr-big"><b>' + n(r.hours) + "</b> hours</p>" + ahead(t, "hours") +
      (r.hoursSplit ? '<p class="wr-sub">Raids ' + n(r.hoursSplit.raids) + "h · dungeons " + n(r.hoursSplit.dungeons) + "h · Crucible " + n(r.hoursSplit.pvp) + "h · everything else " + n(r.hoursSplit.other) + "h</p>" : "") +
      (r.busiest.month ? '<p class="wr-sub">Busiest month <b>' + r.busiest.month + "</b> (" + n(r.busiest.monthHours) + "h) · favourite day <b>" + r.busiest.day + "</b>" +
        (r.busiest.longestDay ? " · longest day " + fmtDate(r.busiest.longestDay) + " (" + r.busiest.longestDayHours + "h)" : "") + "</p>" : "") +
      (months.length ? '<ol class="wr-months" aria-label="Hours by month">' + months.map((x, i) => '<li style="--h:' + Math.round(x / maxM * 100) + '%"><span class="wr-month-bar" aria-hidden="true"></span><span class="wr-month">' + W.MONTHS[i].slice(0, 1) + '<span class="sr-only">' + W.MONTHS[i].slice(1) + ": " + plural(x, "hour", "hours") + "</span></span></li>").join("") + "</ol>" : "") +
      '<p class="wr-note">Time in activities, as Bungie records it: orbit, the Tower and loading screens aren\'t counted.</p>' +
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
    h += '<section class="panel-card wr-panel" aria-labelledby="wr-h-guns"><h2 class="wr-h" id="wr-h-guns">Raid &amp; dungeon weapons</h2>' +
      (r.weapons.length ? '<ol class="wr-rows wr-guns">' + r.weapons.map(w => "<li><span>" + (w.icon ? '<img src="' + BUNGIE + esc(w.icon) + '" alt="" width="32" height="32">' : "") + esc(w.name) + '</span><span class="wr-dim">' + n(w.kills) + " kills</span></li>").join("") + "</ol>" +
        (r.weaponsSampled < r.clearsCounted ? '<p class="wr-note">From your latest ' + n(r.weaponsSampled) + " of " + n(r.clearsCounted) + " clears.</p>" : "")
        : '<p class="wr-sub">No weapon kills in your clears.</p>') + "</section>";
    h += "</div>";
    box.innerHTML = h;
    // The title can change once low-man runs are counted ("Low-man Specialist").
    const ti = document.querySelector(".wr-title"), why = document.querySelector(".wr-why");
    if (ti) ti.textContent = r.title.title;
    if (why) why.textContent = r.title.why; else if (ti && r.title.why) ti.insertAdjacentHTML("afterend", '<p class="wr-why">' + esc(r.title.why) + "</p>");
  }

  // ---------------- the share card ----------------
  // The card in each of the site's themes (dark values from theme.css): accent, glow, a second
  // nebula colour and the background. The carousel starts on the visitor's own theme.
  const CARD_THEMES = [
    ["solar", "Solar", "#ff8f3f", "rgba(255,143,63,0.4)", "#ffd27a"], ["void", "Void", "#b56bff", "rgba(181,107,255,0.4)", "#e3c2ff"],
    ["arc", "Arc", "#3fd6ff", "rgba(63,214,255,0.4)", "#bff2ff"], ["stasis", "Stasis", "#7fb9ff", "rgba(127,185,255,0.4)", "#e4f1ff"],
    ["strand", "Strand", "#3ddc84", "rgba(61,220,132,0.4)", "#b3ffd6"], ["prismatic", "Prismatic", "#ff6fd5", "rgba(255,111,213,0.4)", "#3fd6ff"],
    ["cosmic", "Cosmic", "#7aa2ff", "rgba(139,92,246,0.5)", "#8b5cf6", "#05060f"], ["aurora", "Aurora", "#3ee6c1", "rgba(62,230,193,0.42)", "#ec4899", "#04100f"],
    ["eclipse", "Eclipse", "#ffb347", "rgba(255,120,60,0.45)", "#dc2626", "#0c0505"]
  ].map(([id, name, accent, glow, second, bg]) => ({ id, name, accent, glow, second, bg: bg || "#07080a" }));
  let themeI = Math.max(0, CARD_THEMES.findIndex(x => x.id === document.documentElement.getAttribute("data-theme")));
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
    try { await Promise.all(["700 100px Oswald", "600 100px Oswald", "500 40px Inter", "600 40px Inter", "500 30px 'JetBrains Mono'"].map(f => document.fonts.load(f))); } catch (e){}
    track.classList.toggle("square", shape === "square");
    [...track.children].forEach((cv, k) => paint(cv, LOOP[k], 0.5));
    // Keep the same theme in the middle (the cards change size with the shape).
    goTo(themeI, "auto");
    settle();
  }
  function paint(cv, ti, k){
    const { r, name, t } = cardData;
    const S = shape === "story", Wd = 1080, Ht = S ? 1920 : 1080;
    cv.width = Wd * k; cv.height = Ht * k;
    const g = cv.getContext("2d");
    g.scale(k, k);
    // Dark in every mode (a share card leaves the site), in this card's theme.
    const th = CARD_THEMES[ti], accent = th.accent, glow = th.glow, tint = th.second;
    g.fillStyle = th.bg; g.fillRect(0, 0, Wd, Ht);
    const neb = (x, y, rad, col, a) => { const gr = g.createRadialGradient(x, y, 0, x, y, rad); g.globalAlpha = a; gr.addColorStop(0, col); gr.addColorStop(1, "transparent"); g.fillStyle = gr; g.fillRect(0, 0, Wd, Ht); g.globalAlpha = 1; };
    neb(Wd * 0.85, Ht * 0.12, Wd * 0.9, glow, 0.55); neb(Wd * 0.1, Ht * 0.85, Wd * 0.9, tint, 0.3);
    // Stars, the same every time for the same player.
    let seed = 0; for (const c of String(r.player.id).slice(-9)) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let i = 0; i < (S ? 160 : 100); i++){ g.globalAlpha = 0.25 + rnd() * 0.6; g.fillStyle = "#fff"; g.beginPath(); g.arc(rnd() * Wd, rnd() * Ht, rnd() * 2.2 + 0.4, 0, 7); g.fill(); }
    g.globalAlpha = 1;
    // A thin frame in the accent.
    g.strokeStyle = accent; g.globalAlpha = 0.5; g.lineWidth = 3; g.strokeRect(36, 36, Wd - 72, Ht - 72); g.globalAlpha = 1;

    const fit = (text, font, size, max) => { let s = size; do { g.font = font.replace("{}", s + "px"); s -= 2; } while (g.measureText(text).width > max && s > 20); return g.font; };
    const text = (str, x, y, font, size, col, max, align) => { g.textAlign = align || "left"; g.fillStyle = col; g.font = fit(str, font, size, max || Wd - 160); g.fillText(str, x, y); };
    const M = 80, wide = Wd - 2 * M;
    let y = S ? 190 : 150;
    text("RALLY FLAG WRAPPED", M, y, "500 {} 'JetBrains Mono', monospace", S ? 34 : 30, accent);
    text(String(r.year), Wd - M, y, "700 {} Oswald, sans-serif", S ? 44 : 38, "#ffffff", 300, "right");
    y += S ? 150 : 110;
    text(name, M, y, "600 {} Oswald, sans-serif", S ? 96 : 76, "#ffffff", wide);
    y += S ? 150 : 104;
    text(r.title.title.toUpperCase(), M, y, "700 {} Oswald, sans-serif", S ? 120 : 92, accent, wide);
    if (r.title.why){ y += S ? 70 : 56; text(r.title.why, M, y, "500 {} Inter, Arial, sans-serif", S ? 40 : 32, "#c9ccd4", wide); }

    // The numbers: a 2-column grid.
    const lowman = r.lowman ? r.lowman.total : null;
    const cells = [["Hours played", n(r.hours)], ["Raid clears", n(r.raids.clears)], ["Dungeon clears", n(r.dungeons.clears)]];
    if (lowman) cells.push(["Low-man clears", n(lowman)]);
    if (r.pvp.matches) cells.push(["Crucible K/D", r.pvp.kd.toFixed(2)]);
    if (r.trials.wins) cells.push(["Trials wins", n(r.trials.wins)]);
    if (cells.length % 2 && r.pvp.matches) cells.push(["Crucible matches", n(r.pvp.matches)]);
    const shown = cells.slice(0, S ? 6 : 4), colW = wide / 2, rowH = S ? 190 : 150;
    y += S ? 110 : 70;
    shown.forEach(([label, value], i) => {
      const x = M + (i % 2) * colW, yy = y + Math.floor(i / 2) * rowH;
      text(value, x, yy + (S ? 92 : 76), "700 {} Oswald, sans-serif", S ? 104 : 84, "#ffffff", colW - 30);
      text(label, x, yy + (S ? 142 : 116), "500 {} Inter, Arial, sans-serif", S ? 34 : 28, "#9aa0ab", colW - 30);
    });
    y += Math.ceil(shown.length / 2) * rowH;

    if (S){
      // Favourites and a tally line.
      const lines = [];
      const fav = [r.raids.favorite, r.dungeons.favorite].filter(Boolean).sort((a, b) => b.clears - a.clears)[0];
      if (fav) lines.push(["Most played", fav.name + " · " + plural(fav.clears, "clear", "clears")]);
      if (r.weapons && r.weapons[0]) lines.push(["Top weapon", r.weapons[0].name + " · " + n(r.weapons[0].kills) + " kills"]);
      if (r.busiest.month) lines.push(["Busiest month", r.busiest.month + " · " + n(r.busiest.monthHours) + " hours"]);
      if (r.teammates && r.teammates[0]) lines.push(["Favourite fireteam", r.teammates.slice(0, 2).map(m => m.name.replace(/#\d+$/, "")).join(" & ")]);
      const best = t && t.percent ? [["raidClears", "raid clears"], ["dungeonClears", "dungeon clears"], ["hours", "hours played"], ["trialsWins", "Trials wins"], ["pvpKd", "Crucible K/D"]].filter(([k]) => t.percent[k] >= 50).sort((a, b) => t.percent[b[0]] - t.percent[a[0]])[0] : null;
      // Rows fit above the footer: four, or three with the tally line.
      y += 40;
      for (const [label, value] of lines.slice(0, best ? 3 : 4)){
        text(label.toUpperCase(), M, y, "500 {} 'JetBrains Mono', monospace", 28, accent);
        text(value, M, y + 56, "600 {} Inter, Arial, sans-serif", 44, "#ffffff", wide);
        y += 128;
      }
      if (best) text("More " + best[1] + " than " + t.percent[best[0]] + "% of players looked up on Rally Flag", M, y + 10, "500 {} Inter, Arial, sans-serif", 32, "#c9ccd4", wide);
    }
    if (!S){
      const fav = [r.raids.favorite, r.dungeons.favorite].filter(Boolean).sort((a, b) => b.clears - a.clears)[0];
      if (fav){
        text("MOST PLAYED", M, y + 30, "500 {} 'JetBrains Mono', monospace", 26, accent);
        text(fav.name + " · " + plural(fav.clears, "clear", "clears"), M, y + 82, "600 {} Inter, Arial, sans-serif", 40, "#ffffff", wide);
      }
    }
    text("rallyflag.gg/wrapped", M, Ht - (S ? 110 : 90), "600 {} Oswald, sans-serif", S ? 44 : 38, "#ffffff");
    if (!cv.hasAttribute("data-copy")) cv.setAttribute("aria-label", "Share card, " + th.name + " theme: " + name + ", " + r.year + ". " + r.title.title + ". " + shown.map(([l, v]) => l + " " + v).join(", ") + ".");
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
      show(b.dataset.p, true, b.dataset.name);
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
