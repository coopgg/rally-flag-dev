/* ============================================================
   Rally Flag Wrapped: one player's year in Destiny 2, from Bungie's
   public data. Shared by wrapped.html (browser) and the Discord bot's
   /wrapped (Node, through discord-bot/src/lib/loadWindowModule.js), so
   both say the same thing. No DOM, no storage: the caller hands in how
   to reach Bungie and, optionally, a cache.

     const W = window.RallyFlagWrapped;
     const result = await W.compute({ type, id, year, api, stats, raidActivities, names,
                                      full, cache, onProgress, pgcrLimit });

   api(path)   -> the "Response" of https://www.bungie.net/Platform + path
   stats(path) -> the same from https://stats.bungie.net/Platform (carnage reports)
   raidActivities: window.RaidActivities (hash -> [slug, "raid"|"dungeon", version, name])
   names: { slug: display name } for raids and dungeons with a guide
   full: false = history only (fast: the bot); true = also read each clear's
         carnage report for low-man, flawless, fastest, teammates, the latest
         PvP matches' (pvpLimit, 150) for PvP teammates, and every activity's
         (weaponLimit, 3000, newest first) for weapon kills
   onQuick(result): with full, called with the history-only result first
   cache: optional { get(id) -> Promise<value|null>, put(id, value) } for
          boiled-down carnage reports (a finished run never changes)

   The rules match the Raid & Dungeon Report (assets/report.js): a clear
   is completed with completionReason 0 (dungeons also need a kill or an
   assist); "from the beginning" is Bungie's flag from mid-2022, the
   starting phase before that. Low-man follows d2lowman.report (owner,
   2026-12-04): a dungeon only solo, a raid solo/duo/trio, Salvation's Edge
   also a quad. (The Report keeps dungeon.report's duos.)
   ============================================================ */
window.RallyFlagWrapped = (function(){
  const HOUR = 3600, DAY = 864e5;
  const MODES = { all: 0, raid: 4, dungeon: 82, pvp: 5, trials: 84, ironBanner: 19 };
  const LOWMAN_MOST = { "salvations-edge": 4 };
  const FRESH_FLAG_FROM = Date.UTC(2022, 4, 24, 17);
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const SIZES = ["Solo", "Duo", "Trio", "Quad"];

  async function pool(list, n, fn){
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length){ const k = i++; await fn(list[k], k); } }));
  }
  const v = (a, k) => ((a.values && a.values[k] && a.values[k].basic) || {}).value || 0;

  // Every character's history for one mode, newest first, back to `from`.
  async function history(api, type, id, chars, mode, from, to){
    const out = [];
    await Promise.all(chars.map(async c => {
      for (let page = 0; page < 40; page++){
        const r = await api("/Destiny2/" + type + "/Account/" + id + "/Character/" + c + "/Stats/Activities/?mode=" + mode + "&count=250&page=" + page).catch(() => ({}));
        const list = (r && r.activities) || [];
        let older = false;
        for (const a of list){
          const t = Date.parse(a.period);
          if (t < from){ older = true; break; }
          if (t < to){ a.characterId = c; out.push(a); }
        }
        if (older || list.length < 250) break;
      }
    }));
    return out;
  }

  // A carnage report, boiled down to what Wrapped needs, then read for one player. The
  // cached copy is the same for everyone (it keeps every player's weapon kills), so a
  // report fetched for one player's Wrapped is right for a teammate's too. "v2:" keys:
  // the first cache kept only the first player's weapons and side.
  async function runOf(stats, cache, instanceId, playerId){
    const key = "v2:" + instanceId;
    let rep = cache && await cache.get(key).catch(() => null);
    if (!rep){
      const r = await stats("/Destiny2/Stats/PostGameCarnageReport/" + instanceId + "/");
      const entries = r.entries || [], flag = r.activityWasStartedFromBeginning;
      const fresh = flag === true || ((typeof flag !== "boolean" || Date.parse(r.period) < FRESH_FLAG_FROM) && r.startingPhaseIndex === 0);
      const people = new Map(), weapons = {};
      for (const e of entries){
        const u = (e.player && e.player.destinyUserInfo) || {};
        if (!u.membershipId) continue;
        const name = u.bungieGlobalDisplayName ? u.bungieGlobalDisplayName + "#" + String(u.bungieGlobalDisplayNameCode || 0).padStart(4, "0") : u.displayName || "Guardian";
        people.set(u.membershipId, [u.membershipType, u.membershipId, name, v(e, "team")]);
        for (const w of ((e.extended && e.extended.weapons) || [])){
          const k = ((w.values && w.values.uniqueWeaponKills && w.values.uniqueWeaponKills.basic) || {}).value || 0;
          if (k){ const m = weapons[u.membershipId] = weapons[u.membershipId] || {}; m[w.referenceId] = (m[w.referenceId] || 0) + k; }
        }
      }
      rep = { fresh, players: people.size, flawless: fresh && entries.every(e => !v(e, "deaths")), team: [...people.values()], weapons };
      if (cache) await cache.put(key, rep).catch(() => {});
    }
    const me = rep.team.find(x => x[1] === playerId);
    return Object.assign({}, rep, { weapons: rep.weapons[playerId] || {}, myTeam: me ? me[3] : 0 });
  }

  const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);

  // A one-line "raider type" for the share card, from the year's numbers.
  function titleFor(s){
    const pve = s.raids.clears + s.dungeons.clears, lowman = s.lowman ? s.lowman.total : 0;
    if (lowman >= 10) return { title: "Low-man Specialist", why: lowman + " low-man clears" };
    if (s.trials.wins >= 50) return { title: "Trials Grinder", why: s.trials.wins + " Trials wins" };
    if (s.raids.clears >= 100) return { title: "Raid Machine", why: s.raids.clears + " raid clears" };
    if (s.raids.favorite && s.raids.favorite.clears >= 15 && s.raids.favorite.clears >= s.raids.clears * 0.4) return { title: s.raids.favorite.name + " Regular", why: s.raids.favorite.clears + " clears of one raid" };
    if (s.dungeons.clears > s.raids.clears && s.dungeons.clears >= 10) return { title: "Dungeon Delver", why: s.dungeons.clears + " dungeon clears" };
    if (s.pvp.matches > pve * 4 && s.pvp.matches >= 50) return { title: "Crucible Regular", why: s.pvp.matches + " PvP matches" };
    if (s.busiest.weekend >= 0.6 && s.hours >= 20) return { title: "Weekend Warrior", why: Math.round(s.busiest.weekend * 100) + "% of your time on weekends" };
    if (pve >= 1) return { title: "Fireteam Regular", why: pve + " raid and dungeon clears" };
    return { title: "Guardian", why: "" };
  }

  async function compute(o){
    const { type, id, api } = o, year = o.year || new Date().getUTCFullYear();
    const from = Date.UTC(year, 0, 1), to = Date.UTC(year + 1, 0, 1);
    const progress = o.onProgress || (() => {});
    const acts = o.raidActivities || {}, names = o.names || {};

    progress("Finding your characters…");
    const account = await api("/Destiny2/" + type + "/Account/" + id + "/Stats/?groups=1");
    const chars = ((account && account.characters) || []).map(c => c.characterId);
    if (!chars.length) throw new Error("No characters with stats on this account.");

    progress("Reading your " + year + " activities…");
    const [all, raids, dungeons, pvp, trials, ironBanner] = await Promise.all(["all", "raid", "dungeon", "pvp", "trials", "ironBanner"].map(k => history(api, type, id, chars, MODES[k], from, to)));

    // Raids and dungeons: clears by activity, hours, the favourite.
    const pve = { raid: [], dungeon: [] };
    const tally = (list, kind) => {
      const by = {}; let clears = 0, seconds = 0, attempts = 0;
      for (const a of list){
        seconds += v(a, "timePlayedSeconds"); attempts++;
        const ok = v(a, "completed") === 1 && v(a, "completionReason") === 0 && (kind !== "dungeon" || v(a, "kills") + v(a, "assists") > 0);
        if (!ok) continue;
        const m = acts[a.activityDetails.referenceId] || acts[a.activityDetails.directorActivityHash];
        const slug = m && m[0] ? m[0] : (m && m[3] ? "retired:" + m[3] : "other");
        by[slug] = (by[slug] || 0) + 1; clears++;
        pve[kind].push({ id: a.activityDetails.instanceId, slug, t: Date.parse(a.period), dur: v(a, "activityDurationSeconds"), count: v(a, "playerCount"), deaths: v(a, "deaths") });
      }
      const [favSlug, favClears] = top(by, 1)[0] || [];
      const nameOf = s => names[s] || (s && s.startsWith("retired:") ? s.slice(8) : "Other");
      return { clears, attempts, hours: Math.round(seconds / HOUR), byActivity: top(by, 50).map(([s, n]) => ({ slug: s.startsWith("retired:") ? null : s, name: nameOf(s), clears: n })),
        favorite: favSlug ? { slug: favSlug.startsWith("retired:") ? null : favSlug, name: nameOf(favSlug), clears: favClears } : null, distinct: Object.keys(by).length };
    };
    const R = tally(raids, "raid"), D = tally(dungeons, "dungeon");

    // PvP: matches, wins, K/D; Trials and Iron Banner on their own.
    const pvpOf = list => {
      let matches = 0, wins = 0, kills = 0, deaths = 0, assists = 0, best = 0, seconds = 0;
      for (const a of list){ matches++; if (v(a, "standing") === 0 && v(a, "completed") === 1) wins++; kills += v(a, "kills"); deaths += v(a, "deaths"); assists += v(a, "assists"); best = Math.max(best, v(a, "kills")); seconds += v(a, "timePlayedSeconds"); }
      return { matches, wins, kills, deaths, assists, kd: deaths ? Math.round(kills / deaths * 100) / 100 : kills, bestKills: best, hours: Math.round(seconds / HOUR) };
    };
    const P = pvpOf(pvp), T = pvpOf(trials), I = pvpOf(ironBanner);

    // When you played: every activity Bungie records (strikes, Gambit, patrol,
    // missions… not just raids, dungeons and PvP; a character swap mid-run is
    // two entries, both real time), plus anything the per-mode
    // lists have that the all-activities list missed. Orbit and the Tower aren't
    // activities, so Bungie never counts that time.
    const seen = new Set(), every = [];
    for (const a of all.concat(raids, dungeons, pvp)){ const k = a.activityDetails.instanceId + ":" + a.characterId; if (!seen.has(k)){ seen.add(k); every.push(a); } }
    const months = new Array(12).fill(0), weekdays = new Array(7).fill(0), days = {};
    let totalSeconds = 0;
    for (const a of every){
      const t = Date.parse(a.period), s = v(a, "timePlayedSeconds"), d = new Date(t);
      totalSeconds += s; months[d.getUTCMonth()] += s; weekdays[d.getUTCDay()] += s;
      const k = d.toISOString().slice(0, 10); days[k] = (days[k] || 0) + s;
    }
    // Total, then PvP (every Crucible match, Trials and Iron Banner included) and PvE
    // (everything else: raids, dungeons, strikes, Gambit, patrol, missions…).
    const total = Math.round(totalSeconds / HOUR), pvpH = Math.min(total, P.hours);
    const split = { pve: total - pvpH, raids: R.hours, dungeons: D.hours, pvp: pvpH, trials: T.hours, ironBanner: I.hours };
    split.otherPve = Math.max(0, split.pve - split.raids - split.dungeons);
    const busiestMonth = months.indexOf(Math.max(...months)), favDay = weekdays.indexOf(Math.max(...weekdays));
    const [longestDate, longestSeconds] = top(days, 1)[0] || [null, 0];
    const result = {
      year, from, to, player: { type, id },
      hours: total, hoursSplit: split,
      raids: R, dungeons: D, pvp: P, trials: T, ironBanner: I,
      busiest: { month: totalSeconds ? MONTHS[busiestMonth] : null, monthHours: Math.round(months[busiestMonth] / HOUR), day: totalSeconds ? DAYS[favDay] : null,
        longestDay: longestDate, longestDayHours: Math.round(longestSeconds / HOUR * 10) / 10, months: months.map(x => Math.round(x / HOUR)), weekend: totalSeconds ? (weekdays[0] + weekdays[6]) / totalSeconds : 0 },
      firstClear: (() => { const all = pve.raid.concat(pve.dungeon).sort((a, b) => a.t - b.t)[0]; return all ? { name: names[all.slug] || all.slug.replace(/^retired:/, ""), t: all.t } : null; })(),
      full: false
    };

    // The history-only numbers are ready: a page can show them while the reports load.
    if (o.full && o.onQuick) o.onQuick(Object.assign({}, result, { title: titleFor(result) }));

    if (o.full){
      // Carnage reports: every low-man/flawless candidate, plus the most recent
      // clears (up to pgcrLimit) for teammates; weapons read every activity below.
      const limit = o.pgcrLimit || 300;
      // One fetch per carnage report, however many passes want it.
      const memo = new Map(), report = iid => { if (!memo.has(iid)) memo.set(iid, runOf(o.stats, o.cache, iid, String(id))); return memo.get(iid); };
      const most = c => c.kind === "dungeon" ? 1 : LOWMAN_MOST[c.slug] || 3;
      const all = pve.raid.map(c => Object.assign({ kind: "raid" }, c)).concat(pve.dungeon.map(c => Object.assign({ kind: "dungeon" }, c))).sort((a, b) => b.t - a.t);
      // The history's playerCount counts entries (one per character), so allow two character switches.
      const wanted = all.filter((c, k) => k < limit || c.deaths === 0 || c.count <= most(c) + 2);
      const lowman = {}, flawless = {}, fastest = {}, mates = {}, weapons = {};
      // Teammates count across raids, dungeons and PvP (the latest PvP matches, on your side only).
      const mate = (t, mid, name, k) => { const m = mates[mid] = mates[mid] || { type: t, id: mid, name, clears: 0, matches: 0, together: 0 }; m[k]++; m.together++; };
      let done = 0, lowTotal = 0, flawlessTotal = 0;
      await pool(wanted, 6, async c => {
        try {
          const r = await report(c.id);
          const k = c.kind + ":" + c.slug;
          if (r.fresh && r.players >= 1 && r.players <= most(c)){
            const b = SIZES[r.players - 1] + (r.flawless ? " Flawless" : "");
            (lowman[k] = lowman[k] || {})[b] = (lowman[k][b] || 0) + 1; lowTotal++;
          }
          if (r.flawless){ flawless[k] = (flawless[k] || 0) + 1; flawlessTotal++; }
          if (r.fresh && c.dur && (!fastest[k] || c.dur < fastest[k].dur)) fastest[k] = { dur: c.dur, id: c.id };
          if (all.indexOf(c) < limit) for (const [t, mid, name] of r.team) if (mid !== String(id)) mate(t, mid, name, "clears");
        } catch (e){}
        done++;
        if (done % 10 === 0 || done === wanted.length) progress("Reading your clears' reports… " + Math.round(done / wanted.length * 100) + "%");
      });
      const pvpLimit = o.pvpLimit || 150, pvpRuns = pvp.slice().sort((a, b) => Date.parse(b.period) - Date.parse(a.period)).slice(0, pvpLimit);
      let pvpDone = 0;
      await pool(pvpRuns, 6, async a => {
        try {
          const r = await report(a.activityDetails.instanceId);
          for (const [t, mid, name, team] of r.team) if (mid !== String(id) && r.myTeam && team === r.myTeam) mate(t, mid, name, "matches"); // no teams (Rumble): nobody
        } catch (e){}
        pvpDone++;
        if (pvpDone % 10 === 0 || pvpDone === pvpRuns.length) progress("Reading your PvP matches' reports… " + Math.round(pvpDone / pvpRuns.length * 100) + "%");
      });
      result.pvpSampled = pvpRuns.length;
      // Weapons: kills in every activity of the year (strikes, patrol, Gambit and the
      // Crucible too, not just clears; failed runs count, the kills happened). One
      // report per instance: it already sums every character of yours in it.
      const ids = [...new Set(every.slice().sort((a, b) => Date.parse(b.period) - Date.parse(a.period)).map(a => a.activityDetails.instanceId))];
      const weaponRuns = ids.slice(0, o.weaponLimit || 3000);
      let wDone = 0;
      await pool(weaponRuns, 10, async iid => {
        try { const r = await report(iid); for (const h in r.weapons) weapons[h] = (weapons[h] || 0) + r.weapons[h]; } catch (e){}
        wDone++;
        if (wDone % 25 === 0 || wDone === weaponRuns.length) progress("Counting your weapon kills… " + Math.round(wDone / weaponRuns.length * 100) + "%");
      });
      const label = k => { const [kind, slug] = k.split(":"); return { kind, slug: slug.startsWith("retired:") ? null : slug, name: names[slug] || slug.replace(/^retired:/, "") }; };
      result.lowman = { total: lowTotal, byActivity: Object.entries(lowman).map(([k, b]) => Object.assign(label(k), { badges: b })) };
      result.flawless = { total: flawlessTotal, byActivity: Object.entries(flawless).map(([k, n]) => Object.assign(label(k), { clears: n })) };
      result.fastest = Object.entries(fastest).map(([k, f]) => Object.assign(label(k), f)).sort((a, b) => a.dur - b.dur);
      result.teammates = Object.values(mates).sort((a, b) => b.together - a.together).slice(0, 5);
      result.teammateCount = Object.keys(mates).length;
      result.weaponsSampled = weaponRuns.length; result.activitiesCounted = ids.length; result.clearsCounted = all.length;
      // Weapon names (a few definition lookups). Versions of one weapon (an
      // Adept, a reissue) have their own hashes: they count as one.
      const named = await Promise.all(top(weapons, 12).map(async ([h, kills]) => {
        const d = await o.api("/Destiny2/Manifest/DestinyInventoryItemDefinition/" + h + "/").catch(() => null);
        return { hash: +h, kills, name: ((d && d.displayProperties && d.displayProperties.name) || "Unknown weapon").replace(/ \((Adept|Timelost|Harrowed|Baroque)\)$/, ""), icon: (d && d.displayProperties && d.displayProperties.icon) || null, tier: d && d.inventory ? d.inventory.tierTypeName : "" };
      }));
      const byName = new Map();
      for (const w of named){ const m = byName.get(w.name); if (m) m.kills += w.kills; else byName.set(w.name, Object.assign({}, w)); }
      result.weapons = [...byName.values()].sort((a, b) => b.kills - a.kills).slice(0, 5);
      result.full = true;
    }
    result.title = titleFor(Object.assign({ lowman: result.lowman }, result));
    return result;
  }

  // The few numbers the anonymous tally compares (tools/sync-worker: /wrapped/tally).
  function tallyOf(r){
    return { raidClears: r.raids.clears, dungeonClears: r.dungeons.clears, hours: r.hours, pvpMatches: r.pvp.matches, pvpKd: r.pvp.kd, trialsWins: r.trials.wins };
  }

  return { compute, tallyOf, titleFor, MONTHS };
})();
