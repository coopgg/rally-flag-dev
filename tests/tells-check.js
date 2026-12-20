#!/usr/bin/env node
// AI-tells check (HANDOFF items 160, 181). Three parts, all static (no browser):
//  1. Impeccable's detector (.claude/skills/impeccable) over every public
//     page + theme.css. Findings listed in ALLOWED are known and accepted
//     (owner decisions or false positives, each with its reason); anything
//     else fails.
//  2. Rally Flag's own rules: things that must never come back, plus the
//     strong tells from Wikipedia's "Signs of AI writing" (WIKI_SIGNS).
//  3. A ratchet on template chrome (→ on links, " · " meta strings, em
//     dashes): counts may go down, never up. When the count drops, lower
//     the number in RATCHET so it stays down.
// The review skill that goes with it: .claude/skills/rally-flag-review.
// Run: cd tests && npm run tells
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(process.env.SITE_ROOT || path.join(__dirname, ".."));
const SKILL_ROOT = path.resolve(__dirname, "..");
const DEV_ONLY = new Set(["debug.html", "clan-admin.html", "api-debug.html", "xur-debug.html"]);
const pages = fs.readdirSync(ROOT).filter(f => f.endsWith(".html") && !DEV_ONLY.has(f)).sort();
const scripts = fs.readdirSync(path.join(ROOT, "assets")).filter(f => f.endsWith(".js")).map(f => "assets/" + f).sort();
const read = f => fs.readFileSync(path.join(ROOT, f), "utf8");

// rule id → { why, files? } (no files = accepted on every page)
const ALLOWED = {
  "dark-glow": { why: "the themes' coloured glows: owner's call (HANDOFF item 160 asks), not a bug until decided" },
  "marketing-buzzword": { why: "\"empower\" is a Destiny verb (empowering buffs)", files: ["artifacts.html", "builds.html"] },
  "broken-image": { why: "Distortions' art <img> gets its src from script", files: ["distortions.html"] },
  "pulsing-dot": { why: "Locker farming button: the dot pulses only while farming is running (real status)", files: ["locker.html"] },
  "repeating-stripes-gradient": { why: "stat bars split into 10 segments like the game's", files: ["locker.html", "weapons.html"] },
  "side-tab": { why: "Locker search suggestions: selected row marker", files: ["locker.html"] }
};

// Rally Flag's own never-again rules: [name, regexp, where]
const PAGE_TEXT = pages, CODE = scripts;
const RULES = [
  ["no console.log left in site code", /console\.log\(/, [...PAGE_TEXT, ...CODE]],
  ["no emoji in pages or site scripts", /\p{Emoji_Presentation}|\p{Extended_Pictographic}️/u, [...PAGE_TEXT, ...CODE]],
  ["no vague buttons (Learn more / Get started / Click here / Read more)", />\s*(Learn more|Get started|Click here|Read more)\s*</i, [...PAGE_TEXT, ...CODE]],
  ["no \"Made with love\" footer", /Made with (❤|love|&#10084;|&hearts;)/i, [...PAGE_TEXT, ...CODE]],
  ["no \"Always featured\" label (owner: players know, HANDOFF item 159)", /always[- ]featured<|>\s*Always featured/i, [...PAGE_TEXT, ...CODE]],
  // Wikipedia:Signs of AI writing (WIKI_SIGNS below): the words and phrases
  // it lists as strong tells. None are on the site; keep it that way.
  ["no AI vocabulary from Wikipedia's list (delve, tapestry, testament, pivotal, vibrant, showcase…)",
    /\b(delv(e|es|ing)|tapestr(y|ies)|testament|(stands|serves) as an?\b|pivotal|vibrant|nestled|in the heart of|boasts?|underscor(e|es|ed|ing)|showcas(e|es|ed|ing)|crucial|evolving landscape|indelible|deeply rooted|groundbreaking|renowned|meticulous(ly)?|garner(s|ed|ing)?|bolster(s|ed|ing)?|interplay|enduring|foster(s|ed|ing)?|leverag(e|es|ed|ing)|multifaceted|quietly|dependable|universally|valuable insights|setting the stage|turning point|focal point|key role|vital role)\b/i, [...PAGE_TEXT, ...CODE]],
  ["no chatbot leftovers (\"I hope this helps\", \"Certainly!\", \"As an AI\", \"In conclusion\", utm_source=chatgpt, oaicite)",
    /I hope this helps|\bCertainly!|\bOf course!|absolutely right!|as an AI\b|as a large language model|my (last )?(training|knowledge) (update|cutoff)|In conclusion,|it's important to note|utm_source=(openai|chatgpt|copilot)|oaicite|contentReference\[/i, [...PAGE_TEXT, ...CODE]]
];
// Where the list above comes from: Wikipedia:Signs of AI writing, read
// 2026-12-16 (revision 1391844861; still current 2026-12-17). Update the words
// when the page does: steps in .claude/skills/rally-flag-writing/SKILL.md.
const WIKI_SIGNS = "https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing";

// Template chrome counts across public pages + site scripts. Lower these as
// the cleanup (HANDOFF items 11-12 of the 157-164 batch) takes them out.
const RATCHET = {
  "→ arrows": { re: /→|&rarr;|\\u?2192/g, max: 12 },
  "\" · \" meta separators": { re: / · | &middot; | \\u00b7 /g, max: 184 },
  "em dashes": { re: /—|&mdash;|\\u2014/g, max: 162 },
  // Common words Wikipedia lists for 2026 models: fine one at a time, a tell in bulk.
  "2026 AI words (matters, steady, practical, prioritize, clearer, echoed)": { re: /\b(matters|steady|practical(ly)?|prioriti[sz](e|es|ed|ing)|clearer|echoed)\b/gi, max: 10 },
  "\"not just / not only\"": { re: /\bnot (just|only)\b/gi, max: 10 }
};

let failed = 0;
const pass = m => console.log("✅ " + m);
const fail = (m, d) => { failed++; console.log("❌ " + m + (d ? "\n   " + d : "")); };

// 1. Impeccable
const bin = path.join(SKILL_ROOT, ".claude/skills/impeccable/scripts/impeccable");
const r = spawnSync(bin, ["detect", "--json", "--no-config", ...pages, "assets/theme.css"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 << 20 });
let findings = null;
try { findings = JSON.parse(r.stdout); } catch { /* reported below */ }
if (!Array.isArray(findings)) {
  fail("impeccable detect ran", (r.error ? r.error.message : (r.stderr || "").trim().split("\n").slice(-3).join(" | ")) || "no JSON output");
} else {
  const fresh = findings.filter(f => {
    const a = ALLOWED[f.antipattern], file = path.basename(f.file || "");
    return !(a && (!a.files || a.files.includes(file)));
  });
  const used = new Set(findings.map(f => f.antipattern));
  if (fresh.length) fail(`impeccable: ${fresh.length} new finding(s)`, fresh.map(f => `${path.relative(ROOT, f.file)}${f.line ? ":" + f.line : ""} ${f.antipattern}: ${String(f.snippet).slice(0, 120)}`).join("\n   "));
  else pass(`impeccable: no new findings (${findings.length} known, ${pages.length} pages + theme.css)`);
  const stale = Object.keys(ALLOWED).filter(k => !used.has(k));
  if (stale.length) console.log("   note: no longer found, remove from ALLOWED: " + stale.join(", "));
}

// 2. Own rules
for (const [name, re, files] of RULES) {
  const hits = [];
  for (const f of files) read(f).split("\n").forEach((line, i) => { if (re.test(line)) hits.push(`${f}:${i + 1} ${line.trim().slice(0, 100)}`); });
  hits.length ? fail(name, hits.slice(0, 8).join("\n   ")) : pass(name);
}

// 2b. Spaced mono caps labels (owner, HANDOFF item 197): a CSS rule that sets the
// monospace font and uppercase together. Labels use the body font in sentence case;
// monospace stays for numbers, timers and codes.
{
  const hits = [];
  for (const f of [...pages, "assets/theme.css"]) {
    const src = read(f);
    for (const m of src.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/JetBrains Mono|\.mono\b/.test(m[2]) && /text-transform:\s*uppercase/.test(m[2])) hits.push(`${f}: ${m[1].trim().split("\n").pop().slice(0, 80)}`);
    }
  }
  hits.length ? fail("no spaced mono caps labels (monospace + uppercase in one rule)", hits.slice(0, 8).join("\n   ")) : pass("no spaced mono caps labels (monospace + uppercase in one rule)");
}

// 3. Ratchet
const all = [...pages.filter(f => !/^(raid|dungeon)-(?!guide)/.test(f)), ...scripts].map(read).join("\n");
for (const [name, { re, max }] of Object.entries(RATCHET)) {
  const n = (all.match(re) || []).length;
  if (n > max) fail(`${name}: ${n}, was at most ${max}`, "new template chrome; see .claude/skills/rally-flag-review");
  else pass(`${name}: ${n}${n < max ? ` (down from ${max}: lower RATCHET to ${n})` : ""}`);
}

console.log(`\n${failed ? "❌ " + failed + " AI-tells check(s) failed" : "AI-tells checks passed"}`);
process.exit(failed ? 1 : 0);
