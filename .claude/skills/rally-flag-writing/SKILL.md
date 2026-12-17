---
name: rally-flag-writing
description: Write new Rally Flag content (raid/dungeon guides, builds, God Rolls, armor sets, artifacts, puzzle helper entries, page copy) in the site's own voice, without the AI-writing tells on Wikipedia's "Signs of AI writing" list. Use whenever adding or editing any of the *-data.js files or user-facing text, and when the owner asks to check that list for updates.
---

# Writing for Rally Flag

The readers are Destiny 2 players who already know the game. Write like a
raid lead giving callouts: what to do, who does it, what kills you. Say it
once. Game facts come from sources (Bungie's manifest, light.gg, the
owner's notes). Never pad a field to make it look complete.

Before you finish, run `cd tests && npm run tells`, then read the result
against the lists below. The script catches words. The patterns are on you.

## Field by field

**Raid/dungeon `summary`** (2-3 sentences): the activity's main mechanic
in plain terms, and one thing that makes it different. Don't end on a
promise or a closing line.
- Avoid: "Once you understand that loop, every encounter in this raid is
  a variation on the same theme." Eight summaries ended like this. Each
  one alone reads fine, but together they read as a template.
- Write: "Each encounter adds its own twist to that loop." Or just stop.
- Avoid: "It's widely considered one of the most demanding raids ever
  made." That's a vague attribution.
- Write: "It's one of the hardest raids Bungie has made."

**Encounter `objective` / `roles` / `steps` / `wipe`**: write instructions
in the imperative. Each step is one action. `wipe` says what wipes the team
and how to avoid it. Don't add a moral at the end.
- Avoid: "Speed matters as much as accuracy here." / "Timing matters more
  than aim here."
- Write: "Work fast, but get it right." / "Timing counts for more than
  aim."
- Avoid: "The real threat here is the maze itself: …"
- Write: "There's no wipe mechanic to speak of. Falls and the hard-hitting
  Wizards in the maze are what kill you."

**Build `tagline`**: one line that says what the loop does.

**Build `loop`**: steps in order, with each piece named and what it feeds.

**Build `whyItWorks`**: the mechanical reasons, piece by piece. Don't
grade the build.
- Avoid openers that frame the build: "This build works because…", "Every
  piece here solves a problem for the piece next to it", "Nothing in this
  build is fighting for the same resource", "This build stacks three
  separate systems that all…".
- Avoid praise and rarity claims: "rare even among iconic Destiny 2
  combos", "a deliberate pick", "nothing here is generic filler", "the
  tradeoff is real".
- Write: "Sever, Unravel, Tangles and grenade energy all feed each other."
  / "Three systems here all get Blade Barrage back faster."

**God Roll `note`**: what the key perk does, and the armor or build to pair
it with. If there's no synergy, say so in one short clause.
- Avoid: "turning this into one of the best add-clear tools in the game",
  "it's worth calling out anyway", "doing the real work on this roll".
- Write: "which clears rooms fast." / "Killing Tally carries this roll:"

**Page copy, buttons, empty states**: see `ux-microcopy-audit`. Don't
explain what players already know (rally-flag-review §1).

## Tells to cut

From Wikipedia's list plus Rally Flag's own rewrite:

| Tell | Instead |
|---|---|
| "X matters", "the only thing that matters" | Say what to do: "protect the Relic holder above everything else" |
| "X, not Y" closers ("Both are about timing, not damage.") | State the positive: "Both come down to timing." |
| "not just X but Y", "rather than" in every other sentence | Keep "rather than" only when it's the instruction ("burst, rather than hold the trigger") |
| Trailing "-ing" tails (", keeping the cycle coming back", ", letting you…", ", turning this into…") | ", so the cycle comes back sooner." / ", so you can throw them again." |
| Puffery and significance ("iconic", "stands as", "pivotal", "first meaningful refresh") | Plain facts: "its first real update since 2022" |
| Vague attribution ("widely considered", "many players say") | Name the source or drop the claim |
| Formulaic closers that recur across entries | Vary them, or stop after the last fact |
| Intensifiers and hedges (simply, truly, genuinely, essentially, every single) | Delete them |
| Rule of three by reflex ("damage, healing, and survivability") | List what is really there, however many items |
| Title Case headings, curly quotes in code, emoji, bold scattered in text | Sentence case, straight quotes |
| Same-length short sentences, one after another (2026 style) | Mix the lengths; join related clauses |

The script fails on Wikipedia's strong words (delve, tapestry, testament,
pivotal, vibrant, showcase, underscore, foster, leverage, quietly,
multifaceted…) and on chatbot leftovers. It also ratchets the 2026 words
(matters, steady, practical, prioritize, clearer, echoed) and "not just".
Leave a word in only when it is literal game text, such as a perk or item
name.

**Not tells** (Wikipedia says so; don't rewrite these on sight): correct
grammar, plain or formal prose, a single transition word, mixed casual and
formal tone, a "rather than" that carries the instruction.

## After writing

1. Edited raids-/dungeons-data.js: `node tools/build-guide-pages.js`
   (guide pages + llms.txt).
2. Edited guide, God Roll, build or armor set data, or codes.html:
   `node tools/build-search-index.js`.
3. Edited any prerendered page or its data:
   `PW_CHROMIUM=/opt/pw-browsers/chromium node tools/prerender.js`.
4. `cd tests && npm run tells`. If a ratchet count drops, lower its `max`
   in `tells-check.js`.
5. For a whole new page or guide, also run `rally-flag-review`.

## Keeping the list current

The source is https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing.
The revision we last applied is recorded in `WIKI_SIGNS` in
`tests/tells-check.js` and here: **1391844861 (2026-12-16; still current
on 2026-12-17)**.

When the owner asks for an update:
1. Open the page history
   (`index.php?title=Wikipedia:Signs_of_AI_writing&action=history`). The
   API rate-limits this container (HTTP 429), so read it with the web-fetch
   agent.
2. If there's a newer revision, read the diff from our revision
   (`&diff=cur&oldid=<ours>`).
3. Add new strong words to the RULES regex in `tests/tells-check.js`. Add
   common words to a RATCHET entry at today's count. Add new patterns to the
   table above and to rally-flag-review §2. Remove anything Wikipedia
   dropped.
4. Run `npm run tells`, then rewrite any copy the new rules catch (as in
   HANDOFF item 182).
5. Update the revision id in `WIKI_SIGNS` and above, and add a HANDOFF
   item.
