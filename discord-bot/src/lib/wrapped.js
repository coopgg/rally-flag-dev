/* ============================================================
   /wrapped: a player's year from the site's own engine
   (assets/wrapped-core.js, the same one wrapped.html uses), history-only
   so it's quick and light on the Pi. The full Wrapped (low-man, flawless,
   teammates, weapons and the share card) is one tap away on the site.
   Also adds the player to the anonymous tally (tools/sync-worker
   /wrapped/tally) and shows "ahead of X% of players" once 30 have taken part.
   ============================================================ */
const { loadWindowModule } = require("./loadWindowModule");

const SITE = "https://rallyflag.gg/";
const TALLY_URL = "https://rallyflag-sync.rallyflag.workers.dev/wrapped/tally";

function apiKey(){
  if (process.env.BUNGIE_API_KEY) return process.env.BUNGIE_API_KEY;
  return loadWindowModule("api-keys.js", "RallyFlagAPI", { window: { location: { hostname: "rallyflag.gg" } } }).BUNGIE_API_KEY;
}

// Bungie's "Response", retrying when it asks us to slow down.
function bungie(base){
  return async (path, body) => {
    for (let tries = 0; ; tries++){
      const res = await fetch(base + path, body ? { method: "POST", headers: { "X-API-Key": apiKey(), "Content-Type": "application/json" }, body: JSON.stringify(body) } : { headers: { "X-API-Key": apiKey() } });
      const j = await res.json().catch(() => ({}));
      if (j.ErrorStatus === "SystemDisabled") throw new Error("Bungie's servers are down for maintenance.");
      if ((res.status === 429 || j.ThrottleSeconds > 0) && tries < 4){ await new Promise(r => setTimeout(r, Math.max(1, j.ThrottleSeconds || 2) * 1000 * (tries + 1))); continue; }
      if (j.ErrorCode !== 1) throw new Error(j.Message || "Bungie answered " + res.status);
      return j.Response;
    }
  };
}
const api = bungie("https://www.bungie.net/Platform");

// "Name#1234" -> { type, id, name } (the cross-save primary when there are several).
async function findPlayer(text){
  const m = /^(.+)#(\d{1,4})$/.exec((text || "").trim());
  if (!m) return null;
  const list = await api("/Destiny2/SearchDestinyPlayerByBungieName/-1/", { displayName: m[1].trim(), displayNameCode: +m[2] });
  if (!list || !list.length) return null;
  // As the site's rallyFlagPickMembership (nav.js): LinkedProfiles (cross save's
  // primary, else the membership played last; it also lists ones the search hides),
  // else each candidate's own profile.
  const live = list.filter(x => !x.crossSaveOverride || x.crossSaveOverride === x.membershipType), c = live.length ? live : list;
  let p = c.find(x => x.crossSaveOverride && x.crossSaveOverride === x.membershipType) || c[0];
  const linked = await api("/Destiny2/" + p.membershipType + "/Profile/" + p.membershipId + "/LinkedProfiles/?getAllMemberships=true").catch(() => null);
  const ps = ((linked && linked.profiles) || []).filter(x => !x.isOverridden && x.membershipId);
  const best = ps.find(x => x.isCrossSavePrimary) || ps.sort((a, b) => (Date.parse(b.dateLastPlayed) || 0) - (Date.parse(a.dateLastPlayed) || 0))[0];
  if (best) p = Object.assign({}, p, { membershipType: best.membershipType, membershipId: best.membershipId });
  else if (!p.crossSaveOverride && c.length > 1){
    const last = await Promise.all(c.map(m => api("/Destiny2/" + m.membershipType + "/Profile/" + m.membershipId + "/?components=100")
      .then(r => Date.parse(((r && r.profile && r.profile.data) || {}).dateLastPlayed) || 0, () => -1)));
    p = c[last.indexOf(Math.max(...last))];
  }
  return { type: p.membershipType, id: p.membershipId, name: (p.bungieGlobalDisplayName || m[1].trim()) + "#" + String(p.bungieGlobalDisplayNameCode || m[2]).padStart(4, "0") };
}

async function yearOf(player, year){
  const W = loadWindowModule("wrapped-core.js", "RallyFlagWrapped", { globals: { fetch, Promise, Map, Set, setTimeout } });
  const raidActivities = loadWindowModule("raid-activities.js", "RaidActivities");
  const idx = loadWindowModule("activity-index.js", "ActivityIndex");
  const names = {}; for (const a of idx.raids.concat(idx.dungeons)) names[a.slug] = a.name;
  return W.compute({ type: player.type, id: player.id, year, api, raidActivities, names, full: false });
}

// Adds this player to the anonymous tally; null if it isn't reachable.
async function tally(player, r){
  try {
    const W = loadWindowModule("wrapped-core.js", "RallyFlagWrapped");
    const res = await fetch(TALLY_URL, { method: "POST", headers: { "Content-Type": "application/json", Origin: SITE.slice(0, -1) },
      body: JSON.stringify(Object.assign({ year: r.year, type: player.type, id: player.id }, W.tallyOf(r))), signal: AbortSignal.timeout(5000) });
    return res.ok ? await res.json() : null;
  } catch (e){ return null; }
}

const n = x => Number(x || 0).toLocaleString("en-US");
const plural = (x, one, many) => n(x) + " " + (x === 1 ? one : many);

function formatWrapped(player, r, t){
  const ahead = (k, label) => t && t.percent && t.percent[k] >= 50 ? ` · more ${label} than ${t.percent[k]}% of players on Rally Flag Wrapped` : "";
  const fields = [];
  fields.push({ name: "Raids", value: r.raids.clears ? `${plural(r.raids.clears, "clear", "clears")}${ahead("raidClears", "raid clears")}\nFavourite: **${r.raids.favorite.name}** (${n(r.raids.favorite.clears)})` : "No raid clears yet this year", inline: true });
  fields.push({ name: "Dungeons", value: r.dungeons.clears ? `${plural(r.dungeons.clears, "clear", "clears")}${ahead("dungeonClears", "dungeon clears")}\nFavourite: **${r.dungeons.favorite.name}** (${n(r.dungeons.favorite.clears)})` : "No dungeon clears yet this year", inline: true });
  fields.push({ name: "Time", value: `**${n(r.hours)}** total hours played${ahead("hours", "hours")}` + (r.hoursSplit ? `\nPvE **${n(r.hoursSplit.pve)}h** (raids ${n(r.hoursSplit.raids)}h, dungeons ${n(r.hoursSplit.dungeons)}h) · PvP **${n(r.hoursSplit.pvp)}h**` : "") + (r.busiest.month ? `\nBusiest month: **${r.busiest.month}** (${n(r.busiest.monthHours)}h) · Favourite day: ${r.busiest.day}` : ""), inline: false });
  if (r.pvp.matches) fields.push({ name: "Crucible", value: `${plural(r.pvp.matches, "match", "matches")} · ${n(r.pvp.wins)} wins · K/D **${r.pvp.kd.toFixed(2)}**${ahead("pvpKd", "K/D")}\nBest game: ${plural(r.pvp.bestKills, "kill", "kills")}`, inline: true });
  if (r.trials.matches || r.ironBanner.matches) fields.push({ name: "Trials & Iron Banner", value: (r.trials.matches ? `Trials: ${n(r.trials.wins)} wins in ${plural(r.trials.matches, "match", "matches")}${ahead("trialsWins", "Trials wins")}` : "No Trials this year") + "\n" + (r.ironBanner.matches ? `Iron Banner: ${n(r.ironBanner.wins)} wins in ${plural(r.ironBanner.matches, "match", "matches")}` : "No Iron Banner this year"), inline: true });
  const link = `${SITE}wrapped.html?p=${player.type}-${player.id}`;
  return {
    embed: {
      title: `${player.name}'s ${r.year} in Destiny 2`,
      url: link,
      description: `**${r.title.title}**${r.title.why ? ` · ${r.title.why}` : ""}`,
      color: 0x7aa2ff,
      thumbnail: { url: `${SITE}assets/flag-loop.gif` },
      fields,
      footer: { text: "Rally Flag Wrapped · low-man, flawless, teammates and your share card on the site" + (t && t.n ? ` · ${n(t.n)} players so far` : "") }
    },
    link
  };
}

module.exports = { findPlayer, yearOf, tally, formatWrapped };
