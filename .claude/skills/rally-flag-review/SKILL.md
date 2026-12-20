---
name: rally-flag-review
description: Review Rally Flag pages for AI-made tells, over-explaining, sell-readiness and launch gaps, skipping the owner's deliberate choices. Use before promoting, after building or restyling a page, when writing user-facing copy, or when the owner asks "does this look AI-made?" / "is it ready?".
---

# Rally Flag review

Rally Flag is a Destiny 2 companion site for players who already know the
game. This review asks three questions about a page:
1. Does it look or read like nobody chose it (AI defaults)?
2. Does it tell players things they already know?
3. Would a stranger know in three seconds what it's for and what to do next?

Always run the automated half first: `cd tests && npm run tells`. That
runs Impeccable's detector plus Rally Flag's own rules (no `console.log`, no
emoji, no vague buttons, no "Made with love", no "Always featured") and the
template-chrome ratchet. Then do the reading half below. For copy, use
`rally-flag-writing` (the house voice, field by field) plus the
`humanizer` and `ux-microcopy-audit` skills. For a deeper design pass, use
`impeccable critique`/`audit`.

## Owner decisions: never flag these

- **Subclass theme colours**, including purple Void and the Cosmic theme.
  They come from the game's subclasses, and the player picks one. Do flag
  contrast in any theme.
- **Stars on Cosmic only** (HANDOFF item 158). Do flag a starfield on any
  other theme.
- **Barlow** body font at weight 500 (HANDOFF item 157), with Oswald headings.
- **Squircle corners** where supported (HANDOFF item 156).
- **HUD look on live data:** monospace numbers, timers and counts on live
  game data (resets, power, stats). The taste-skill house rules against
  these are overruled here. Labels are not data: since HANDOFF item 197
  they use the body font in sentence case, never spaced mono caps (the
  tells check fails on monospace + uppercase in one rule).
- Anything `tests/tells-check.js` lists in `ALLOWED` with a reason. Two
  entries there are open questions for the owner, not settled: the themes'
  coloured glows (`dark-glow`) and Distortions' looping shine (`marquee`).
  Mention them once if they matter, then move on.

A trait isn't a flaw when someone chose it. It becomes one when nobody did.

## 1. Don't over-explain

The owner's rule: "I don't want to over-explain things." The audience plays
Destiny. Cut anything that tells them what they already know:
- Badges or labels for things that never change. For example, "Always
  featured" on The Desert Perpetual and Equilibrium was removed, and they
  aren't shown as featured at all (HANDOFF item 159).
- A label that repeats its heading: a "Raid" eyebrow inside a "Raids"
  section, or "Armor set" above an armor set chip whose name already says so.
- Helper text that restates the control ("Click to expand", "Use the search
  box to search").
- "(this means…)" asides, game terms defined for players who use them
  daily, intros before the content, closing summaries.
- The same note on every card when it's true of all of them.

Show what changes week to week. When unsure, delete it and see if anything
is lost.

## 2. AI tells

Each tell is a default that nobody picked. Fix each one by choosing
something, not by making the page look dated. A Reddit thread showed that
going "anti-AI" can leave a site looking 20 years old.

**Template chrome** (the ratchet counts the first three; the counts may only
go down):
- "→" on links and buttons. Keep it only where it really means "go".
- " · " joining meta strings. Use structure instead (separate elements,
  labels).
- Em dashes in copy. Use commas, colons, full stops or parentheses.
- An ALL-CAPS eyebrow above every heading, and monospace on labels that
  aren't data.
- 01/02/03 markers on things that aren't a sequence; one accented word in a
  headline.
- A fade-up on every section; a hover lift on every card; looping shine or
  pulse with no meaning.
- Dot pills: a tiny dot plus a half-opacity outlined pill, everywhere.
- A rule line before a label, or beside it.
- The SaaS card kit: identical cards, one radius, the same grey shadow and a
  gradient wash on everything.

**Copy:**
- "Not just X, it's Y" (negative parallelism); forced groups of three;
  one-line zingers to close.
- Stock words: leverage, seamless, elevate, unlock (fine as a game term),
  empower (fine as the Destiny buff), robust, dive in, effortlessly,
  comprehensive, quietly, foster, multifaceted.
- Vague buttons: "Learn more", "Get started", "Click here". A button says
  where it goes ("Open the Vault of Glass guide").
- Title Case On Every Heading. Rally Flag uses sentence case except for
  proper names.
- Catchy slogans instead of saying what the page does. Even paragraph
  rhythm. Facts that can't be checked.

**Wikipedia's "Signs of AI writing"**
(https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing, read
2026-12-16, revision 1391844861; HANDOFF item 181). The script fails on its
strong words (delve, tapestry, testament, stands/serves as, pivotal,
vibrant, showcase, underscore, foster, leverage, quietly, multifaceted…)
and chatbot leftovers, and ratchets its common 2026 words (matters, steady,
practical, prioritize, clearer, echoed) and "not just". Read for the rest:
- Puffing up significance: tying a detail to a bigger trend ("marks a
  shift", "reflects broader", "setting the stage for").
- Trailing "-ing" clauses that add meaning ("…, highlighting how",
  "…, ensuring that").
- Vague links instead of saying the role: "associated with", "in
  connection with".
- Weasel attributions: "players say", "many consider" with no source.
- 2026 style: lots of short 8-20 word sentences of the same length, heavy
  full stops and commas, "rather than" contrasts, hedges like "based on
  available information".
- Title Case headings, bold scattered through text, an emoji to open a
  list item, curly quotes in code.
Wikipedia also lists what is not a tell, so don't flag these on their own:
perfect grammar, plain or formal prose, a transition word, or mixed
casual and formal tone. Its older signs (em dashes, "In conclusion",
promotional words like "nestled" or "renowned") still count here when
they show up.

**Code** (visible to anyone who views the source):
- `console.log` (checked by the script), emoji in code or comments, debug
  globals on public pages, comments that narrate the obvious, error handling
  for cases that can't happen.

## 3. Sell-ready (even though nothing is sold)

- **The headline says what you get.** Home's first line should make a
  player think "this is for me" within three seconds. It shouldn't be a
  feature list or a slogan.
- **One main action above the fold.** Other actions are visibly secondary.
  Don't overload the hero.
- **A real person:** who runs it (CoopGG), where to find them (stream,
  Discord) and credits for contributors.
- **Proof:** real numbers (Discord members, Wrapped cards made, guides
  written) where a player decides whether to trust it.
- **Contact:** a way to reach a person that isn't a form into the void.
- **Specific CTAs** that say where they go.
- **No irrelevant backstory** on the Home page. Talk about yourself in
  terms of what the visitor gets.

## 4. Launch checklist (from a "you vibe coded an app, but did you…" list)

State for Rally Flag as of HANDOFF item 160. Update it when one changes.

Done:
- CI on every push (site checks, Locker, AI tells).
- Daily live check plus a theme contrast pass.
- Dev works as staging.
- Unit and regression tests for the Locker and the bot.
- Sitemap, robots.txt, structured data, llms.txt, and copies of the pages
  for crawlers without JavaScript.
- A real 404 page; loading, empty and failed states on the live-data pages.
- Accessibility (axe on every page, keyboard walkthroughs).
- Desktop and phone sizes.
- Custom domain with SSL.
- Link-preview images and a favicon.
- Caching (the service worker).
- Privacy and terms pages.
- No secrets in the repo.
- Players can delete their synced loadouts and share links.
- A share-link cap per account.

Doesn't apply (no accounts, payments or AI features of our own):
password reset, email verification, evals, prompt injection, token
limits, cookie consent (no tracking cookies), database restore drills
(Cloudflare D1 keeps its own backups).

Open (each needs the owner's go-ahead):
- Error tracking for script errors on rallyflag.gg.
- Dependabot for `tests/` and `discord-bot/`.
- Per-IP rate limits on the sync Worker and the DIM relay.
- A slow-network test (only slow fonts are tested today).
- A README for people.
- A spending cap on the Cloudflare account (the owner does this in the
  dashboard).
- Analytics: none, on purpose so far.

## Reporting

Group findings by the four sections above. For each one, give `file:line`,
what a visitor sees, why it reads as default or redundant, and the fix. Put
the fixes that change the most visible pages first. Leave out owner
decisions entirely. Don't pad the list: if a section is clean, say so in one
line.
