/* ============================================================
   Runs every slash command the way Discord would, without Discord:
   fake interactions for every build, weapon, class filter and the live
   rotation, checking Discord's limits (2,000 characters a message, 25
   autocomplete choices of at most 100 characters) and that nothing throws.
     node test/commands.test.js        (npm test)
   Network: /thisweek asks Bungie for Master surges (works offline too,
   without them).
   ============================================================ */
const fs = require("fs");
const path = require("path");

const dir = path.join(__dirname, "..", "src", "commands");
const commands = Object.fromEntries(fs.readdirSync(dir).filter(f => f.endsWith(".js")).map(f => { const c = require(path.join(dir, f)); return [c.data.name, c]; }));
let failures = 0, checks = 0;
const check = (ok, what, detail) => { checks++; if (!ok){ failures++; console.log("❌ " + what + (detail ? " — " + detail : "")); } };

function fake(name, options = {}, focused = ""){
  const replies = [];
  const opts = { getString: k => options[k] ?? null, getFocused: () => focused };
  return { replies, interaction: {
    commandName: name, options: opts, replied: false, deferred: false,
    reply: async r => { replies.push(r); }, followUp: async r => { replies.push(r); }, editReply: async r => { replies.push(r); },
    deferReply: async () => {}, respond: async r => { replies.push({ choices: r }); }
  } };
}
const textOf = r => typeof r === "string" ? r : (r.content || "") + (r.embeds || []).map(e => JSON.stringify(e.toJSON ? e.toJSON() : e)).join("");
const lengthOk = r => (typeof r === "string" ? r : r.content || "").length <= 2000;

(async () => {
  // Definitions Discord will accept.
  for (const [name, c] of Object.entries(commands)){
    let json; try { json = c.data.toJSON(); } catch (e){ check(false, "/" + name + " definition", e.message); continue; }
    check(/^[a-z0-9_-]{1,32}$/.test(json.name) && json.description.length <= 100, "/" + name + " name and description within Discord's limits");
  }
  const { loadWindowModule } = require("../src/lib/loadWindowModule");
  const BUILDS = loadWindowModule("builds-data.js", "BuildsData").BUILDS;
  const WEAPONS = loadWindowModule("god-rolls-data.js", "GodRollsData").WEAPONS;

  const run = async (name, options, focused) => { const f = fake(name, options, focused); try { await (focused != null ? commands[name].autocomplete : commands[name].execute)(f.interaction); } catch (e){ check(false, "/" + name + " " + JSON.stringify(options) + " threw", e.stack.split("\n").slice(0, 2).join(" ")); } return f.replies; };

  for (const n of ["distortion", "thisweek"]){
    const r = await run(n, {});
    check(r.length === 1 && lengthOk(r[0]) && /rallyflag\.gg/.test(textOf(r[0])), "/" + n + " answers once, under 2,000 characters, with site links", r[0] && textOf(r[0]).slice(0, 120));
  }
  for (const cls of [null, "Titan", "Hunter", "Warlock"]){
    const r = await run("builds", cls ? { class: cls } : {});
    check(r.length === 1 && lengthOk(r[0]), "/builds " + (cls || "(all)") + " under 2,000 characters", r[0] && String(textOf(r[0]).length));
  }
  for (const b of BUILDS){
    const r = await run("build", { name: b.slug });
    check(r.length === 1 && lengthOk(r[0]) && textOf(r[0]).includes(b.title) && textOf(r[0]).includes("builds.html#build-" + b.slug), "/build " + b.slug);
  }
  for (const w of WEAPONS){
    const r = await run("godroll", { weapon: w.slug });
    check(r.length === 1 && lengthOk(r[0]) && textOf(r[0]).includes(w.name) && textOf(r[0]).includes("god-rolls.html#weapon-" + w.slug), "/godroll " + w.slug);
  }
  for (const [n, opt] of [["build", "name"], ["godroll", "weapon"]]){
    for (const q of ["", "a", "zzzz-nothing"]){
      const r = await run(n, {}, q), ch = (r[0] && r[0].choices) || [];
      check(ch.length <= 25 && ch.every(c => c.name.length >= 1 && c.name.length <= 100 && String(c.value).length <= 100), "/" + n + " autocomplete \"" + q + "\" within limits", ch.length + " choices");
    }
    const miss = await run(n, { [opt]: "zzzz-nothing" });
    check(miss.length === 1 && /Couldn't find/.test(textOf(miss[0])), "/" + n + " says so when nothing matches");
  }
  if (commands.wrapped) await require("./wrapped.test.js")(commands.wrapped, run, check);
  console.log((failures ? "❌ " : "✅ ") + (checks - failures) + "/" + checks + " bot checks passed");
  process.exit(failures ? 1 : 0);
})();
