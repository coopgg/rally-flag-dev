// /wrapped, called from commands.test.js. Uses Bungie's real API (a known player).
module.exports = async (cmd, run, check) => {
  const last = r => r[r.length - 1] || {};
  let r = await run("wrapped", { player: "no-code-here" });
  check(r.length === 1 && /full Bungie name/.test(r[0].content), "/wrapped without a #code explains the format");
  r = await run("wrapped", { player: "Zzqqxxnobody#9999" });
  check(/Couldn't find a Destiny player/.test(String(last(r).content || last(r))), "/wrapped says so for an unknown player", JSON.stringify(last(r)).slice(0, 200));
  const t0 = Date.now();
  r = await run("wrapped", { player: "ThaBrickWalker#1023" });
  const out = last(r), e = out.embeds && out.embeds[0] && (out.embeds[0].toJSON ? out.embeds[0].toJSON() : out.embeds[0]);
  const btn = out.components && out.components[0] && out.components[0].toJSON().components[0];
  check(!!e && /ThaBrickWalker#1023's \d{4} in Destiny 2/.test(e.title) && e.fields.some(f => f.name === "Raids" && /clears/.test(f.value)) && JSON.stringify(e).length < 6000 &&
    btn && /^https:\/\/rallyflag\.gg\/wrapped\.html\?p=3-4611686018490085399$/.test(btn.url), "/wrapped answers with the year in an embed and a button to the full Wrapped", JSON.stringify(e || out).slice(0, 300));
  console.log("   /wrapped took " + Math.round((Date.now() - t0) / 1000) + "s here; " + (e ? e.description : ""));
};
