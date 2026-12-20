# Rally Flag — project guide for Claude Code

Static Destiny 2 companion site (plain HTML/CSS/JS, no build step). Current
status and next steps live in `.claude/HANDOFF.md`; read it at the start of
a session.
The design system (look, tokens, type, components, motion, voice, the
new-page checklist) is in `.claude/DESIGN.md`; read it before building or
restyling anything visible.

## Two repos, two sites

| Repo | Serves | Notes |
|---|---|---|
| `coopgg/rally-flag-dev` (this one) | https://coopgg.github.io/rally-flag-dev/ (GitHub Pages from `main`) | Work happens here first. Pushing to `main` deploys dev in ~1 min. |
| `coopgg/rally-flag` | https://rallyflag.gg (GitHub Pages, `CNAME`) | Production. Only promote what the owner has reviewed on dev. |

**Promoting dev → prod is a patch, not a copy.** Prod intentionally lacks
dev-only files, so apply only the reviewed commit range:

```bash
git -C rally-flag-dev diff --binary <last-synced-dev-sha> <reviewed-dev-sha> -- . \
  ':(exclude)debug.html' ':(exclude)clan-admin.html' ':(exclude)discord-bot' \
  ':(exclude)api-debug.html' ':(exclude)xur-debug.html' ':(exclude).claude' \
  ':(exclude)skills-lock.json' ':(exclude).gitignore' ':(exclude)tools' \
  ':(exclude)tests' ':(exclude).github' > /tmp/promote.patch
git -C rally-flag apply --reject /tmp/promote.patch
```

(`--binary` carries new or changed images, e.g. `assets/art/*.jpg`; without it
git refuses them.) Once the promotion is live on rallyflag.gg, tell IndexNow
(Bing → ChatGPT search, Copilot) which pages changed:
`node tools/indexnow.js <last-synced-dev-sha> <reviewed-dev-sha>` (the key file
`a4e3706e8626fed14b3a824b7d612ef2.txt` must be live; `--all` sends the whole
sitemap). Nothing should reject; a reject means prod and dev drifted — stop and look.
After applying, `diff -rq` the two trees: the only differences should be
`CNAME`, `.gitignore` and the dev-only files above. (The Locker's
files were excluded too until it launched on 2026-10-28.) (Until 2026-10-17,
dev's `vendors.html` carried a Xûr "Predicted Next Drop" preview that
always rejected; it now lives only in `xur-debug.html`. Keep unreleased
experiments in the debug pages, not in public pages.) (`design-preview.html` and
`assets/look-mix.*` existed on dev for a while as item 8 mock-ups and were
deleted again; if a promotion range spans them, their add+delete cancels out.)

## Things that bite

- **Bungie API key is origin-locked.** Requests from `localhost` get HTTP 500.
  To test with live data, serve local files *at the dev origin*: in
  Playwright, `context.route('https://coopgg.github.io/rally-flag-dev/**', …)`
  fulfilling from disk. Playwright does not route redirect targets, so any
  mock that redirects must use an HTML `location.replace`, not a 302.
- **Per-host credentials** in `assets/api-keys.js` (dev vs `rallyflag.gg`).
  `www.rallyflag.gg` would fall back to dev credentials.
- **Every page's `<head>` has an inline boot script** (theme, light/dark/auto
  mode, and the `.rf-boot` load-shift guard). Its single source is
  `tools/boot-script.js`; `node tools/sync-boot-script.js` stamps it into
  every page (and rebuilds the guide pages). Never edit a page's copy; the
  site checks fail if one differs. It stays inline on purpose (an external
  file would block first paint on a request). Keep its logic in sync with
  `getStoredTheme` / `getStoredModePref` / `resolveMode` in `assets/nav.js`.
  New page: copy the boot `<script>` block from any page, then run the sync.
  The same sync stamps the Content-Security-Policy `<meta>` just before it
  (policy in `tools/sync-boot-script.js`, HANDOFF item 126): a new outside
  host (API, images, embed) must be added there or the browser blocks it,
  and the site checks fail on any blocked request.
- **Pages fill content from script at the end of `<body>`.** `.rf-boot` keeps
  `<main>` and `<footer>` laid out but invisible until DOMContentLoaded +
  web fonts (fonts capped at 400ms; 2.5s fallback). New pages need: the boot
  script, `<div id="site-nav"></div>`, `<main id="main-content" tabindex="-1">`
  around content, `<footer>`, and `assets/nav.js`.
- **Caching:** GitHub Pages sends `max-age=600`. `service-worker.js`
  revalidates (`cache: "no-cache"`) and rewrites `Cache-Control`, so deploys
  show on the next page view. Bump `CACHE_NAME` when changing the worker.
- **Sign-in** (`assets/oauth.js`, `oauth-callback.html`): pending state lives
  in localStorage (shared across tabs), tokens in sessionStorage, and a
  10-minute handoff lets the tab that started sign-in adopt it. iPhone
  home-screen installs can't share storage with Safari; the manifest uses
  `display: minimal-ui` so the icon opens in Safari.
- **Body font: `font-family:var(--font-sans)`** (Barlow since HANDOFF item
  157; was Inter), never a bare `'Barlow', sans-serif`. The stack adds
  "Barlow Fallback" (Arial/Liberation/Helvetica) and "Barlow Fallback
  Roboto" faces in `theme.css`, size-adjusted to Barlow Medium's width, so
  text wraps the same before and after a late font swap (a 2→3-line
  subtitle on Armor Set Bonuses was a 0.56 CLS on slow fonts). Body text
  is weight 500; Barlow 400 reads thin on dark backgrounds.
- **Light mode colours:** use `--accent-text` for accent-coloured text and
  `--accent-fill` / `--accent-fill-deep` with `--on-accent` for solid fills.
  Raw `--accent` fails contrast on light backgrounds.
- **Raid/dungeon guides are generated pages.** `raid-<slug>.html` /
  `dungeon-<slug>.html` (22 files) are built by `node tools/build-guide-pages.js`
  from the templates `raid-guide.html` / `dungeon-guide.html` plus the data
  files, so each has its own title, description, canonical and og/twitter
  tags with the activity's art (link previews never run JS). After editing a
  template or raids-/dungeons-data.js, re-run it; `--check` exits 1 if any
  page is stale. Never hand-edit the generated files. The templates forward
  old `?slug=` links to the generated page. Link with
  `rallyFlagGuideHref(kind, slug)` (nav.js). `tools/` is dev-only. The same
  run writes `assets/activity-index.js`, a 4KB summary (name, slug, art,
  difficulties, armorSlugs, encounterCount) that listing pages (Home, This
  Week, Raids, Dungeons) load instead of the full ~180KB guide data.
- **Prerendered copies for crawlers without JavaScript** (HANDOFF item 137).
  The guides, Raids, Dungeons, Guides, God Rolls, Builds, Armor Sets,
  Artifacts and Codes are drawn by script; `node tools/prerender.js` (needs
  Playwright + PW_CHROMIUM) renders each and writes its content as plain
  semantic HTML into `<noscript id="prerendered">` before `</main>`
  (browsers with JavaScript ignore it; AI crawlers like GPTBot/ClaudeBot
  don't run scripts). Re-run after changing one of those pages, its data or
  the guide templates (after build-guide-pages.js, which keeps the copies);
  the site checks fail if a copy is stale. Mark sign-in prompts and other
  noise `data-no-prerender`; a control whose text matters (God Rolls' perk
  buttons) `data-prerender-item` inside a `data-prerender-list`. A copied
  page that waits on Bungie (God Rolls) carries `<main data-live-data=
  "loading">` and sets it to `loaded` / `failed` when its requests are done;
  prerender.js copies it only after `loaded` (a pause in the content is not
  the end: Bungie's pace made the old "stopped changing" wait copy
  half-loaded cards) and skips it on `failed`. It also
  writes faq.html's FAQPage structured data. Live/personal pages (This
  Week, Home, lookups) are deliberately not copied: a copy would go stale.
  `llms.txt` is generated by build-guide-pages.js.
- **Quick search** (nav.js `setupQuickSearch`; `/`, Ctrl/⌘+K or the bar's
  search button; the Locker keeps `/` for itself): menu pages at runtime plus
  `assets/search-index.js`, GENERATED by `node tools/build-search-index.js`
  from the raid/dungeon (encounters), God Roll, build and armor set data and
  codes.html. Re-run it after changing any of those; the site checks fail if
  it's stale or a result points at a missing page.
- **Art tints** (`assets/art-tints.js`, GENERATED by
  `python3 tools/build-art-tints.py`, needs network + Pillow): each piece of
  activity art's average colour, shown behind it while it loads
  (`rallyFlagArtThumb` / `rallyFlagArtTint` in nav.js; pages with art load the
  file before nav.js). New raid, dungeon or other art → re-run it
  (`--check` lists art without a tint).
- **Canonical tags** match each page's `og:url` (the generated guide pages
  set their own).
- **Cosmic layer + official art.** `theme.css` ("Cosmic layer") draws the
  starfield (`body::before`, Cosmic theme only since HANDOFF item 158), panel edge/glow and art styles from the theme
  tokens. Raids/dungeons carry `art` (pgcrImage path from Bungie's
  DestinyActivityDefinition) in their data files; `rallyFlagArtUrl()` /
  `rallyFlagArtThumb()` in `nav.js` build the URL / card thumbnail. New raid
  or dungeon → look up its pgcrImage in the manifest and add `art`. If the
  manifest only has a placeholder (Pantheon), save key art as a 1280×720 JPG
  in `assets/art/` and use that relative path.
- **Card grids keep every card the same size.** Static card grids use CSS
  grid with `repeat(auto-fit|auto-fill, minmax(N, 1fr))` + `grid-auto-rows:
  1fr`. Grids of cards that open (God Rolls, Armor Sets, Artifacts, Builds)
  stay `align-items:start` and reserve the variable bits instead (fixed line
  counts / min-heights). New card content that can vary in length needs the
  same treatment or the grid stops matching.
- **Locker (live on rallyflag.gg since 2026-10-28).** `locker.html` + `assets/locker.js` show the
  signed-in player's weapons/armor (one GetProfile call) with God Roll
  matches and armor set progress. `assets/locker-worker.js` downloads
  Bungie's DestinyInventoryItemLiteDefinition (~3MB gz), trims it to ~6MB
  and caches it in IndexedDB per manifest version. Armor sets join Bungie's
  DestinyEquipableItemSetDefinition to sets-data.js by name or slug.
  `locker.html?demo` uses `assets/locker-demo.json`, built by
  `node --max-old-space-size=6144 tools/build-locker-demo.js <manifest dir>`
  from real hashes (needs the full item, plug set, item set and stat
  tables). In nav.js's Loadouts section and the sitemap; `rallyFlagHasLocker()`
  (nav.js, true) gates it and God Rolls' Locker buttons. Stage 2 (moving, equipping,
  locking, postmaster pulls, desktop drag and drop) posts to
  /Platform/Destiny2/Actions/Items/{TransferItem,EquipItem,SetLockState,
  PullFromPostmaster}/ one at a time; these need the app's "Move or equip
  Destiny gear" OAuth scope (owner, bungie.net), and players re-sign-in
  after it's enabled. Bungie's profile lags a moment behind moves, so
  every change goes into a 5-minute sessionStorage journal laid over any
  profile minted before it (older of response/secondary minted stamps);
  DestinyItemNotFound triggers a one-item GetItem lookup and one retry.
  A move onto a full slot (9) first sends that slot's most spare item to
  the vault (`makeRoom` in `moveTo`, HANDOFF item 180), as DIM does.
  After every action the profile re-syncs on its own (1.5s debounce).
  Farming mode (per character, sessionStorage) runs every 45s while the
  tab is visible: inventory over 7 per slot and postmaster gear go to the vault.
  Junk cleanup sends vault Junk to a character's free spaces (and turns that
  character's farming off).
  Two layouts (`WIDE` = min-width 1100px, re-renders on change). Wide =
  DIM desktop (`renderAll`, whole window, HANDOFF item 190): a postmaster
  row with each character's under its card, then per slot, character cells
  aligned under their cards (equipped | inventory, n/9 under the equipped
  item), then that slot's vault (type/class groups packed side by side), or
  beside the characters with "Vault beside" (`state.side`); the item popup
  opens beside the tile (`placeNear`); DIM's Item Feed on the right
  (`renderFeed`, HANDOFF item 191); Large/Small tiles (`#tile-size`,
  item 192); cards are plain
  divs, pinned with the search box in `#locker-head` (sticky, solid, full
  width) so they stay over their columns while scrolling,
  with armor stat totals / vault space + currencies (worker DB `schema`:
  bump SCHEMA in locker-worker.js whenever the stored shape changes).
  Narrower = DIM mobile (`renderOne`): the cards pick `state.focus`, one
  owner shown; under 640px the cards are a scroll-snap carousel (the centred
  card is shown, `settleCards`), with DIM's Weapons / Armor / Inventory tabs
  along the bottom (Inventory = that character's postmaster + materials),
  filters folded behind "Filters" (HANDOFF item 187), the six view tabs
  behind one switcher (HANDOFF item 188), and DIM's item sheet: "Equip on" /
  "Move to" emblem rows at its bottom, then a full-width transfer card
  (`TOAST_ITEM`); vault "Grouped by type" or "One grid" (`#group-by`,
  HANDOFF item 189). The Locker opens on the character played
  last (`ACTIVE_CHAR`, dateLastPlayed) and checks every minute while visible
  (`checkActive`, components=200 only) to follow a switch in game. "Character
  + vault" (`state.pair`, `#pair-toggle`): phone = each slot's vault under the
  character; wide = one row per slot, character beside its vault, the cards
  pick the character (HANDOFF item 186). Drag a tile
  onto a card, a character cell (wide) or the
  "Move to" bar (shown a tick after dragstart; changing the DOM inside
  dragstart cancels the drag in Chrome).
  Loadouts tab (`renderLoadouts`, `#loadouts`): loadouts saved in the
  browser (per account, localStorage; `snapshot` keeps gear, subclass, mods,
  shaders, ornaments), in-game loadouts and max Power: `maxPowerPlan` /
  `equipSet` / `makeRoom` (shared `spareFirst` ordering with farming).
  In-game loadouts: component 206 + Actions/Loadouts/EquipLoadout (also
  sets subclass and mods); missing items are moved onto the character first.
  DIM import: dim.gg links go through the Cloudflare Worker in
  `tools/dim-relay/` (dim.gg has no CORS); deployed by the owner from the
  Cloudflare dashboard, so changing it means pasting the file there again.
  Their subclass, mods and shaders/ornaments go on with
  Actions/Items/InsertSocketPlugFree (see HANDOFF item 41).
  Saved loadouts sync to a second Worker + D1 (`tools/sync-worker/`,
  HANDOFF item 45), keyed by Destiny account, checked against Bungie.
  Share links (`?share=<id>`, HANDOFF item 55) use the same Worker's
  `shares` table; opening one needs no sign-in. Search filters, bulk
  actions, perk/mod switching and the loadout editor: HANDOFF item 56.
  Armor optimizer (its own Builder tab, `#builder`, since item 170; on phones under 420px "Armor Sets" reads "Sets" so the tabs fit): HANDOFF items 60, 168 (stat mods, masterworking, "up to"), 169 (fragments, always use / leave out), 172 (tuning mods; numbers in `assets/optimizer-data.js`, GENERATED by `tools/build-optimizer-data.py`) and 177 (Similar armor: k-means groups like D2AP's Clustering, `id:` search term). God Rolls tab + links from
  god-rolls.html (wish list, `?q=` search): HANDOFF item 79. Copies tab (`#copies`, clean up a weapon's copies by
  the perks you want; on phones "God Rolls" reads "Rolls"): HANDOFF item 179. Materials, touch long-press/swipe,
  keyboard shortcuts and the Compare bottom drawer (`showDialog`; the
  dialog's `close` event is async): HANDOFF item 64.
  Clarity perk descriptions (their usage rules, versions.json check;
  `CLARITY_ON_PROD` in locker.js, on since launch): HANDOFF item 65.
  `?demo` simulates every action locally. Test the
  real path with Playwright: a fake session in sessionStorage
  (`rallyflag_bungie_auth`) plus routed Profile/Actions endpoints.
- **Weapon lookup** (`weapons.html` + `assets/weapons.js`, HANDOFF item 83):
  every Legendary/Exotic weapon from the Locker's item database (same worker
  and IndexedDB cache, so a SCHEMA bump there rebuilds both), details from
  Bungie's API per weapon. `?w=<hash>` links a version.
- **Raid & Dungeon Report** (`report.html` + `assets/report.js`, HANDOFF
  item 84): public stats for any Bungie name. `assets/raid-activities.js` is
  generated by `tools/build-raid-activities.js` (needs network); re-run it
  after adding a raid or dungeon, and `tools/build-raid-seals.js` (writes
  `assets/raid-seals.js` for the guides' seal line) once it has a seal.
- **Crucible & Trials** (`pvp.html` + `assets/pvp.js`, HANDOFF item 101): the
  menu's PvP section (last; the site is mainly PvE). Any player's PvP from
  Bungie's public stats (Character/0 = every character) and metrics;
  Bungie's Trials match stats are incomplete, so Trials leads with metrics. Trials
  and Iron Banner cards (items 117-119, 121): Trials is off in Iron Banner
  weeks; this weekend's three maps come from match history (players this browser
  looked up → PGCR players; no player ids in the code).
- **Wrapped** (`wrapped.html` + `assets/wrapped.js`, HANDOFF item 142): any
  player's year from `assets/wrapped-core.js`, which the Discord bot's
  `/wrapped` also loads (so a change there changes both; run
  `cd discord-bot && npm test`). Anonymous percentages from the sync
  Worker's `POST /wrapped/tally` (`wrapped` table). Share card is a canvas
  with no outside images (keep it that way or it can't be saved).
- **Discord bot** (`discord-bot/`, dev-only): the Pi runs a clone of this
  repo and reads the site's `assets/*.js`, so data changes reach it with a
  `git pull`. New or changed command options need `npm run deploy-commands`.
- **Seals & Triumphs** (`seals.html` + `assets/seals.js`, HANDOFF item 87):
  any player's seals from public profile components; definitions from Your
  Week's worker (bump its SCHEMA when the stored shape changes).
- **Your Week (live on rallyflag.gg since 2026-10-22).** `your-week.html` + `assets/your-week.js`
  (+ `your-week-worker.js` for Bungie's definitions, `your-week-demo.json`
  for `?demo`, built by `tools/build-your-week-demo.js`): the signed-in
  player's week against This Week's rotation (featured raids/dungeons with
  each character's clears since reset from activity history, season pass,
  milestones, pursuits, seals). Owner wanted it off the Locker and under
  This Week (HANDOFF item 61). In the site menu's Live section after This
  Week, and linked both ways by the "This week's rotation | Your week" switch.
- **Master raid surges** (Home, This Week): `assets/master-surges.js` reads
  Bungie's public milestones; new Master raid or surge → add its hash
  there (HANDOFF item 67).
- **Standalone pages:** `<body data-nav="standalone">` (nav.js) hides the
  site menu and Discord/Ko-fi, keeps brand + settings (theme, sign-in). The
  Locker used it while it was a dev-only preview; since going public it has
  the normal menu and its links (`PUBLIC_SITE = ""`) stay on the same site.
- **`404.html`** is served for any missing path at any depth; it sets `<base>`
  to the site root and writes its asset tags from script. Keep that pattern.

## Testing approach that worked

**Automated:** `tests/site-check.js` (see `tests/README.md`) runs on every
push via GitHub Actions (`.github/workflows/site-checks.yml`) and covers
script errors, axe, sideways scroll, broken images, text <12px, CLS,
generated guide pages, old-link forwarding and internal links for every
public page at desktop/phone × dark/light. `tests/tells-check.js` (`npm run tells`, in the same workflow) checks for AI-made tells: Impeccable's detector with known findings in `ALLOWED`, Rally Flag's own rules (including Wikipedia's "Signs of AI writing" words, HANDOFF item 181) and a ratchet on → / " · " / em dash counts (lower `RATCHET` when they drop). The review that goes with it is the `rally-flag-review` skill (owner decisions it never flags, no over-explaining, sell-ready, launch checklist). `.github/workflows/live-check.yml` runs the same checks daily against
rallyflag.gg (`LIVE_URL`) plus a colour-contrast pass for every page in every
other theme × dark/light (`THEMES=1`; new theme → add it to `OTHER_THEMES`). Run it locally before pushing:
`cd tests && npm ci && npm run check && npm run tells`. A red run on dev means don't promote.
`tests/` and `.github/` are dev-only.

**By hand, for anything visual or new:**

Headless Chromium is the test bench (Playwright; in containers running as
root, Chrome needs `--no-sandbox` — the taste-skill inspector takes a
`CHROME_PATH` wrapper script that adds it). For each change: keyboard-only
walkthroughs, axe-core (`wcag2a/aa`, `wcag21aa`, `wcag22aa`, `best-practice`),
layout-shift (CLS) via `PerformanceObserver`, and pixel or geometry
comparison against the previous version / live prod to prove "no visual
change" claims. Test desktop (1280) and phone (390), dark and light.

## Skills in this repo

`.claude/skills/` holds review and style skills: `web-design-guidelines`
(fetches Vercel's rules), `design-taste-frontend` (lint + real-browser
inspector + critique rubric), `redesign-existing-projects` (audit checklist),
taste-skill style presets/generators, and 67 `typeui-*` design-system briefs.
Added 2026-12-11 for the "doesn't look AI-made" work: `impeccable` (24
design commands incl. critique/audit/clarify/distill, plus a 62-rule
AI-tell scanner: `.claude/skills/impeccable/scripts/impeccable detect
<file|url>`), `humanizer` (rewrites copy that reads as AI-written) and
`ux-microcopy-audit` (buttons, errors, empty states, filler). Impeccable
flagged Inter (now Barlow) and the coloured glows; whether to keep them is the owner's
call, not a bug.
`rally-flag-review` (HANDOFF item 160) is ours, not from a source; run it
before promotions and on new pages. `rally-flag-writing` (HANDOFF item 183,
also ours) is the voice guide for new guides, builds, God Rolls and page
copy, with the Wikipedia AI-signs list and how to update it.
Added 2026-12-17 (HANDOFF item 184): GreenSock's official `gsap-*` skills
(core, timeline, scrolltrigger, plugins, performance, utils; `gsap-react`
left out, no React here). Only the Locker loads GSAP (`assets/gsap.min.js`
+ `Flip.min.js`, deferred; `flipRender` in locker.js, HANDOFF item 185).
Another page that uses it: load the same self-hosted files (CSP is
`'self'`) on that page only, and keep `prefers-reduced-motion`. ThreeUI (from
the same video) was not added: React only, and its MCP needs Pro.
Sources and hashes are in `skills-lock.json` (`npx skills update`).

The taste inspector's house rules (no eyebrows, no hairlines, etc.) conflict
with Rally Flag's deliberate HUD-style look; treat those findings as a design
decision for the owner, not bugs. The exception is monospace labels: the owner
called spaced mono caps an AI tell (HANDOFF item 197), so labels use the body
font in sentence case and monospace stays for numbers, timers and codes.
