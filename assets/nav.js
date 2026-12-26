/* ============================================================
   Shared top nav + persistent theme/mode picker.
   Every page includes this file and a `<div id="site-nav"></div>`
   right after the opening <body> tag. Set `<body data-nav-group="...">`
   to control which top-level nav link is marked active. A page shared on
   its own (the Locker preview) sets `<body data-nav="standalone">`: the bar
   keeps the brand (not a link) and the settings menu (theme, mode, sign-in)
   but drops the site menu and the Discord / Ko-fi buttons. Groups:
     "distortions" | "setbonuses" | "guides" | "godrolls" | "artifacts" | "builds" | "puzzlehelper" | "codes" | "tracker" | "vendors" | "publicevents" | "debug"

   Theme (element) and mode (auto/light/dark) are stored in localStorage
   so they persist across every page on the site, not just the one
   you're on. First-ever visit picks a random element once, then
   remembers it from then on until changed via the menu.
   ============================================================ */
(function(){
  // Cosmic / Aurora / Eclipse aren't subclasses, so first-time visitors
  // still get a random subclass theme (SUBCLASS_THEMES); those are there to pick.
  const SUBCLASS_THEMES = ["solar", "void", "arc", "stasis", "strand", "prismatic"];
  const THEMES = SUBCLASS_THEMES.concat(["cosmic", "aurora", "eclipse"]);
  const THEME_LABELS = { solar: "Solar", void: "Void", arc: "Arc", stasis: "Stasis", strand: "Strand", prismatic: "Prismatic", cosmic: "Cosmic", aurora: "Aurora", eclipse: "Eclipse" };
  const STORAGE_THEME_KEY = "rallyflag_theme";
  // Mode preference: "light" or "dark" when the visitor picked one; no
  // value means Auto (follow the device's prefers-color-scheme).
  const STORAGE_MODE_PREF_KEY = "rallyflag_mode_pref";
  // Old key: written as "dark" on every visit before Auto existed, so
  // only a stored "light" reflects an actual choice. Migrated, then removed.
  const LEGACY_MODE_KEY = "rallyflag_mode";
  const MODE_PREFS = ["auto", "light", "dark"];
  const MODE_PREF_LABELS = { auto: "Auto", light: "Light", dark: "Dark" };
  const systemLightQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;

  // Grouped (rather than one flat list) once the link count grew past
  // ~10 — same labeled-section treatment the Appearance panel already
  // uses (.nav-menu-section/.nav-menu-section-label), reused here for
  // visual consistency between the two dropdown panels.
  const NAV_SECTIONS = [
    {
      label: "Live",
      items: [
        { label: "This Week", href: "this-week.html", group: "thisweek" },
        { label: "Your Week", href: "your-week.html", group: "yourweek" },
        { label: "Seals & Triumphs", href: "seals.html", group: "seals" },
        { label: "Tracker", href: "tracker.html", group: "tracker" },
        { label: "Vendors", href: "vendors.html", group: "vendors" },
        { label: "Distortions", href: "distortions.html", group: "distortions" }
      ]
    },
    {
      label: "Loadouts",
      items: [
        { label: "Builds", href: "builds.html", group: "builds" },
        { label: "God Rolls", href: "god-rolls.html", group: "godrolls" },
        { label: "Weapon Lookup", href: "weapons.html", group: "weapons" },
        { label: "Armor Sets", href: "armor-set-bonuses.html", group: "setbonuses" },
        { label: "Artifacts", href: "artifacts.html", group: "artifacts" }
      ]
    },
    {
      label: "Reference",
      items: [
        { label: "Guides", href: "guides.html", group: "guides" },
        { label: "Raid & Dungeon Report", href: "report.html", group: "report" },
        { label: "Wrapped", href: "wrapped.html", group: "wrapped" },
        { label: "Public Events", href: "public-events.html", group: "publicevents" },
        { label: "Puzzle Helper", href: "puzzle-helper.html", group: "puzzlehelper" },
        { label: "Codes", href: "codes.html", group: "codes" },
        { label: "Tools", href: "tools.html", group: "tools" }
      ]
    },
    {
      // PvP, last: Rally Flag is mainly PvE.
      label: "PvP",
      items: [
        { label: "Crucible & Trials", href: "pvp.html", group: "pvp" }
      ]
    }
  ];
  // Which of a Bungie name's memberships holds the Destiny account (HANDOFF items 152, 154).
  // Cross save's primary when there is one; overridden memberships never; otherwise the
  // one played most recently. Bungie's LinkedProfiles answers all of that in one call and
  // also lists memberships the name search leaves out (Twisdid#9275: the search and
  // GetMembershipsById show only an old PS4 account; LinkedProfiles also has the Steam
  // one played yesterday). kiatoki#8655: an empty Xbox membership listed first. If that
  // call fails, each candidate's own profile decides.
  // `api(path)` is the page's own: it returns the Response or throws.
  const msCandidates = list => { const l = (list || []).filter(m => !m.crossSaveOverride || m.crossSaveOverride === m.membershipType); return l.length ? l : (list || []); };
  const msCross = list => list.find(m => m.crossSaveOverride && m.crossSaveOverride === m.membershipType);
  window.rallyFlagPickMembershipNow = list => { const c = msCandidates(list); return msCross(c) || c[0] || null; };
  window.rallyFlagPickMembership = async (list, api) => {
    const c = msCandidates(list), cross = msCross(c), first = cross || c[0];
    if (!first) return null;
    try {
      const r = await api("/Destiny2/" + first.membershipType + "/Profile/" + first.membershipId + "/LinkedProfiles/?getAllMemberships=true");
      const ps = ((r && r.profiles) || []).filter(p => !p.isOverridden && p.membershipId);
      const best = ps.find(p => p.isCrossSavePrimary) || ps.sort((a, b) => (Date.parse(b.dateLastPlayed) || 0) - (Date.parse(a.dateLastPlayed) || 0))[0];
      if (best) return Object.assign({}, first, { membershipType: best.membershipType, membershipId: best.membershipId, crossSaveOverride: best.isCrossSavePrimary ? best.membershipType : 0 });
    } catch (e){}
    if (cross || c.length < 2) return first;
    const last = await Promise.all(c.map(m => api("/Destiny2/" + m.membershipType + "/Profile/" + m.membershipId + "/?components=100")
      .then(r => Date.parse(((r && r.profile && r.profile.data) || {}).dateLastPlayed) || 0, () => -1)));
    return c[last.indexOf(Math.max(...last))];
  };
  // Suggestion buttons: ' data-ms="1-id,3-id"' when there's a choice to make on click.
  window.rallyFlagMembershipChoice = list => { const c = msCandidates(list); return !msCross(c) && c.length > 1 ? ' data-ms="' + c.map(m => m.membershipType + "-" + m.membershipId).join(",") + '"' : ""; };
  window.rallyFlagPickChip = async (b, api) => {
    const m = await window.rallyFlagPickMembership((b.dataset.ms || b.dataset.p).split(",").map(x => { const [t, id] = x.split("-"); return { membershipType: +t, membershipId: id, crossSaveOverride: 0 }; }), api);
    return m.membershipType + "-" + m.membershipId;
  };
  // Under a looked-up player's name: every account on their Bungie name, with its
  // platform, when there is more than one to choose from (HANDOFF item 155). From
  // LinkedProfiles (overridden cross-save accounts left out), newest first; each links
  // to the same page for that account. `p` is "type-id"; one request per account,
  // however often the page redraws its header.
  const ACCOUNT_KINDS = { 1: ["Xbox", "xboxLiveLogo"], 2: ["PlayStation", "psnLogo"], 3: ["Steam", "steamLogo"], 5: ["Stadia", "stadiaLogo"], 6: ["Epic Games", ""], 10: ["Demon", ""] };
  const accountJobs = new Map();
  window.rallyFlagAccounts = (h, p, api) => {
    if (!h || !/^\d+-\d+$/.test(p || "")) return;
    const [type, id] = p.split("-");
    if (!accountJobs.has(p)) accountJobs.set(p, api("/Destiny2/" + type + "/Profile/" + id + "/LinkedProfiles/?getAllMemberships=true")
      .then(r => ((r && r.profiles) || []).filter(x => !x.isOverridden && x.membershipId), () => []));
    accountJobs.get(p).then(ps => {
      const next = h.nextElementSibling;
      if (ps.length < 2 || !h.isConnected || (next && next.classList.contains("rf-accounts"))) return;
      const when = d => { const t = new Date(d); if (isNaN(t)) return ""; const days = (Date.now() - t) / 864e5;
        return days < 1 ? "played today" : days < 2 ? "played yesterday" : "played " + t.toLocaleDateString("en-US", t.getFullYear() === new Date().getFullYear() ? { month: "short", day: "numeric" } : { month: "short", year: "numeric" }); };
      const href = k => { const u = new URL(location.href); u.searchParams.set("p", k); return u.pathname.split("/").pop() + u.search; };
      const nav = document.createElement("nav");
      nav.className = "rf-accounts"; nav.setAttribute("aria-label", "Accounts on this Bungie name");
      nav.innerHTML = '<span class="rf-accounts-label">Accounts on this name</span>' + ps.slice().sort((a, b) => (Date.parse(b.dateLastPlayed) || 0) - (Date.parse(a.dateLastPlayed) || 0)).map(x => {
        const k = x.membershipType + "-" + x.membershipId, [label, icon] = ACCOUNT_KINDS[x.membershipType] || ["Account", ""];
        return '<a href="' + href(k) + '"' + (k === p ? ' aria-current="page"' : "") + ">" + (icon ? '<img src="https://www.bungie.net/img/theme/bungienet/icons/' + icon + '.png" alt="" width="16" height="16">' : "") +
          label + (x.dateLastPlayed ? '<span class="rf-accounts-when">' + when(x.dateLastPlayed) + "</span>" : "") + "</a>";
      }).join("");
      h.insertAdjacentElement("afterend", nav);
    });
  };
  // The Locker is live everywhere (launched 2026-10-28). Pages that link
  // into it (God Rolls) ask this; returning false again would hide it.
  window.rallyFlagHasLocker = () => true;
  if (window.rallyFlagHasLocker()){
    // First in Loadouts, as it will be on prod.
    NAV_SECTIONS.find(s => s.label === "Loadouts").items.unshift({ label: "Locker", href: "locker.html", group: "locker" },
      { label: "Armor builder", href: "locker.html#builder", group: "locker-builder" });
  }
  // Debug tools (debug.html and the throwaway/noindexed API test pages
  // it links to) only exist on the dev site. Hidden by hostname rather
  // than deleted so this exact file can ship to prod unmodified — no
  // manual "strip the Debug section" step at promotion time.
  if (window.location.hostname !== "rallyflag.gg"){
    NAV_SECTIONS.push({
      label: "Debug",
      items: [
        { label: "Debug", href: "debug.html", group: "debug" }
      ]
    });
  }
  const NAV_ITEMS = NAV_SECTIONS.flatMap(section => section.items);

  const DISCORD_INVITE_URL = "https://discord.gg/9rp2QAfNZs";
  // Inline SVG (not an <img>) so it recolors with currentColor like the
  // rest of the nav buttons in both light and dark mode, no extra asset.
  const SEARCH_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>';
  const DISCORD_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>';

  const KOFI_URL = "https://ko-fi.com/coopgg";
  // Simple coffee-cup glyph, not Ko-fi's exact logo mark — reads clearly
  // as "support/coffee" at nav-icon size without risking an inaccurate
  // reproduction of their actual brand mark.
  const KOFI_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V8Z"/><path d="M17 9.5h1.5a2.5 2.5 0 0 1 0 5H17"/><path d="M8 4.5c-.6.6-.6 1.4 0 2s.6 1.4 0 2"/><path d="M12 4.5c-.6.6-.6 1.4 0 2s.6 1.4 0 2"/></svg>';

  // Site-menu button. Was the ☰ text glyph, which renders as an emoji on
  // some platforms and at a different weight per font; drawn to match the gear.
  const MENU_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
  // Gear outline (same 16px stroke style as the Ko-fi glyph) for the
  // settings button — a second ☰ here read as a duplicate of the site
  // menu button on the left.
  const SETTINGS_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';

  const BUNGIE_ROOT = "https://www.bungie.net";

  // Real subclass icons, sourced directly from Bungie's CDN (via Destiny
  // Item Manager's asset references) — static URLs, no API key needed.
  const THEME_ICON_PATHS = {
    solar:     "/common/destiny2_content/icons/8d9818f39c419bbe081d78397362406d.png",
    void:      "/common/destiny2_content/icons/6c9ea5cd14b20cd2af43522151a9ebbf.png",
    arc:       "/common/destiny2_content/icons/e0a4d33058adbb90c0499cf84444b4b0.png",
    stasis:    "/common/destiny2_content/icons/5724cfee09280d8d4f725e34281cec8b.png",
    strand:    "/common/destiny2_content/icons/e2f88241a0deb487b306679155c5cfeb.png",
    prismatic: "/common/destiny2_content/icons/8f8283c4f518dbd2239ba1f60b91d14f.png"
  };

  // Accent colors per theme, used as swatch backgrounds so icons stay
  // visible in both light and dark mode (unlike the neutral panel color).
  const THEME_ACCENT_COLORS = {
    solar: "#ff8f3f",
    void: "#b56bff",
    arc: "#3fd6ff",
    stasis: "#7fb9ff",
    strand: "#3ddc84",
    prismatic: "#ff6fd5",
    cosmic: "linear-gradient(135deg, #3b82f6, #8b5cf6)",
    aurora: "linear-gradient(135deg, #2dd4bf, #ec4899)",
    eclipse: "linear-gradient(135deg, #fbbf24, #dc2626)"
  };
  // The non-subclass themes have no Bungie icon; a small four-point star instead.
  const COSMIC_ICON_SVG = '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff" aria-hidden="true"><path d="M12 1.5l2.6 7.9 7.9 2.6-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6z"/></svg>';
  function themeIconHtml(theme){
    return THEME_ICON_PATHS[theme] ? '<img src="' + BUNGIE_ROOT + THEME_ICON_PATHS[theme] + '" alt="">' : COSMIC_ICON_SVG;
  }

  // localStorage can throw (blocked site data, some private modes); the
  // nav must still render, just without remembering the choice.
  // Official activity art. raids-data.js / dungeons-data.js store each
  // activity's pgcrImage path (`art`); these turn it into a URL and into
  // the 16:9 card thumbnail. A path without a leading "/" is a local file
  // (assets/art/). No art → the name's initials.
  window.rallyFlagArtUrl = path => !path ? "" : path.charAt(0) === "/" ? "https://www.bungie.net" + path : path;
  // The art's average colour (assets/art-tints.js, tools/build-art-tints.py),
  // shown behind it while it loads; "" when the page didn't load the tints.
  window.rallyFlagArtTint = path => (path && window.RallyFlagArtTints && /^#[0-9a-f]{6}$/.test(window.RallyFlagArtTints[path] || "")) ? window.RallyFlagArtTints[path] : "";
  window.rallyFlagArtThumb = (item, eager) => {
    const url = window.rallyFlagArtUrl(item.art), tint = window.rallyFlagArtTint(item.art);
    const initials = item.name.replace(/^The /, "").split(/\s+/).map(w => w[0]).join("").slice(0, 2);
    return '<div class="art-thumb"' + (tint ? ' style="background-color:' + tint + '"' : "") + ">" + (url
      ? '<img src="' + url + '" alt=""' + (eager ? '' : ' loading="lazy"') + '>'
      : '<div class="art-fallback" aria-hidden="true">' + initials + '</div>') + '</div>';
  };

  // Each raid/dungeon guide is its own static page (raid-<slug>.html /
  // dungeon-<slug>.html, generated by tools/build-guide-pages.js) so link
  // previews in Discord etc. show that activity's name, summary and art.
  window.rallyFlagGuideHref = (kind, slug) => kind + "-" + slug + ".html";

  function storageGet(key){ try { return localStorage.getItem(key); } catch (e) { return null; } }
  function storageSet(key, value){ try { localStorage.setItem(key, value); } catch (e) {} }
  function storageRemove(key){ try { localStorage.removeItem(key); } catch (e) {} }

  // Each page's <head> has a tiny inline script that applies the stored
  // theme/mode before first paint (otherwise light-mode visitors saw a
  // dark, accent-less flash until this file ran). Keep its logic in sync
  // with getStoredTheme / getStoredModePref / resolveMode.
  function getStoredTheme(){
    let theme = storageGet(STORAGE_THEME_KEY);
    if (!theme || !THEMES.includes(theme)){
      theme = document.documentElement.getAttribute("data-theme");
      if (!THEMES.includes(theme)) theme = SUBCLASS_THEMES[Math.floor(Math.random() * SUBCLASS_THEMES.length)];
      storageSet(STORAGE_THEME_KEY, theme);
    }
    return theme;
  }

  function getStoredModePref(){
    let pref = storageGet(STORAGE_MODE_PREF_KEY);
    const legacy = storageGet(LEGACY_MODE_KEY);
    if (legacy !== null){
      if (pref !== "light" && pref !== "dark" && legacy === "light"){
        pref = "light";
        storageSet(STORAGE_MODE_PREF_KEY, pref);
      }
      storageRemove(LEGACY_MODE_KEY);
    }
    return pref === "light" || pref === "dark" ? pref : "auto";
  }

  function resolveMode(pref){
    if (pref !== "auto") return pref;
    return systemLightQuery && systemLightQuery.matches ? "light" : "dark";
  }

  // Browser UI color (mobile address bar, installed-app title bar)
  // follows light/dark mode — matches --bg in theme.css.
  const MODE_THEME_COLORS = { dark: "#07080a", light: "#f3f4f7" };

  function applyTheme(theme){
    document.documentElement.setAttribute("data-theme", theme);
    storageSet(STORAGE_THEME_KEY, theme);
    const btnIcon = document.getElementById("nav-menu-icon");
    if (btnIcon) btnIcon.innerHTML = themeIconHtml(theme);
    document.querySelectorAll(".element-swatch").forEach(el => {
      const isActive = el.dataset.theme === theme;
      el.classList.toggle("active", isActive);
      el.setAttribute("aria-pressed", String(isActive));
    });
  }

  let currentModePref = "auto";

  function applyModePref(pref){
    currentModePref = pref;
    if (pref === "auto") storageRemove(STORAGE_MODE_PREF_KEY);
    else storageSet(STORAGE_MODE_PREF_KEY, pref);
    const mode = resolveMode(pref);
    document.documentElement.setAttribute("data-mode", mode);
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.content = MODE_THEME_COLORS[mode];
    document.querySelectorAll(".mode-option").forEach(el => {
      el.setAttribute("aria-pressed", String(el.dataset.modePref === pref));
    });
  }

  function buildMenuPanel(){
    const swatchesHtml = THEMES.map(theme =>
      // Real <button>s (not divs) so the swatches are reachable with Tab
      // and pickable with Enter/Space; aria-pressed marks the current one.
      '<button type="button" class="element-swatch" data-theme="' + theme + '" title="' + THEME_LABELS[theme] + '"' +
        ' aria-label="' + THEME_LABELS[theme] + ' theme" aria-pressed="false" style="background:' + THEME_ACCENT_COLORS[theme] + '">' +
        themeIconHtml(theme) +
      '</button>'
    ).join("");

    return (
      '<div class="nav-menu-panel" id="nav-menu-panel">' +
        '<div class="nav-menu-section">' +
          '<div class="nav-menu-section-label">Appearance</div>' +
          '<div class="mode-options" role="group" aria-label="Color mode">' +
            MODE_PREFS.map(pref =>
              '<button type="button" class="mode-option" data-mode-pref="' + pref + '" aria-pressed="false"' +
                (pref === "auto" ? ' title="Match your device setting"' : '') + '>' + MODE_PREF_LABELS[pref] + '</button>'
            ).join("") +
          '</div>' +
        '</div>' +
        '<div class="nav-menu-section">' +
          '<div class="nav-menu-section-label">Theme</div>' +
          '<div class="element-grid" role="group" aria-label="Theme">' + swatchesHtml + '</div>' +
        '</div>' +
        '<div class="nav-menu-section" id="nav-auth-section"></div>' +
      '</div>'
    );
  }

  // Loads assets/api-keys.js and assets/oauth.js on demand so pages don't
  // have to remember to include them just to get the sign-in widget in
  // the menu — same "one place to maintain" idea as setupPWA() below.
  // Skips a script that's already on the page (several pages include
  // api-keys.js themselves for their own Bungie API calls).
  function loadScript(src){
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
  }

  function ensureAuthReady(){
    const apiKeysReady = window.RallyFlagAPI ? Promise.resolve() : loadScript("assets/api-keys.js");
    return apiKeysReady
      .then(() => window.RallyFlagAuth ? Promise.resolve() : loadScript("assets/oauth.js"));
  }

  function renderAuthSection(){
    const section = document.getElementById("nav-auth-section");
    if (!section || !window.RallyFlagAuth) return;

    if (RallyFlagAuth.isSignedIn()){
      const name = String(RallyFlagAuth.getDisplayName() || "Signed in").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
      section.innerHTML =
        '<div class="nav-menu-section-label">Bungie.net</div>' +
        '<div class="nav-auth-signed-in">' +
          '<span class="nav-auth-name" title="' + name + '">' + name + '</span>' +
          '<button class="nav-auth-signout" id="nav-auth-signout">Sign out</button>' +
        '</div>';
      document.getElementById("nav-auth-signout").addEventListener("click", () => RallyFlagAuth.signOut());
    } else {
      section.innerHTML =
        '<div class="nav-menu-section-label">Bungie.net</div>' +
        '<button class="nav-auth-btn" id="nav-auth-signin">Sign in with Bungie.net</button>';
      document.getElementById("nav-auth-signin").addEventListener("click", () => RallyFlagAuth.signIn());
    }
  }

  // Installs the manifest/icons/service worker on every page that loads
  // this file, so there's a single place to maintain "installable app"
  // behavior instead of duplicating <head> tags across every HTML file.
  function setupPWA(){
    const head = document.head;

    const manifestLink = document.createElement("link");
    manifestLink.rel = "manifest";
    manifestLink.href = "manifest.json";
    head.appendChild(manifestLink);

    const themeColor = document.createElement("meta");
    themeColor.name = "theme-color";
    themeColor.content = MODE_THEME_COLORS.dark; // applyModePref() updates it
    head.appendChild(themeColor);

    // No apple-mobile-web-app-capable: it forces iPhone home-screen icons
    // into a full-screen app whose storage is walled off from Safari, and
    // Bungie sign-in always finishes in Safari, so it could never complete
    // inside the app. Without it (and with manifest display "minimal-ui",
    // which iOS treats as a regular browser tab) the icon opens in Safari
    // and sign-in works in place. Android still installs it as an app.

    const appleTitle = document.createElement("meta");
    appleTitle.name = "apple-mobile-web-app-title";
    appleTitle.content = "Rally Flag";
    head.appendChild(appleTitle);

    const appleIcon = document.createElement("link");
    appleIcon.rel = "apple-touch-icon";
    appleIcon.href = "assets/icon-192.png";
    head.appendChild(appleIcon);

    if ("serviceWorker" in navigator){
      window.addEventListener("load", () => {
        navigator.serviceWorker.register("service-worker.js").catch(() => {});
      });
    }
  }

  // Clickjacking guard. GitHub Pages can't send X-Frame-Options or a CSP
  // frame-ancestors header, so a page loaded inside another site's frame
  // (where buttons could be hidden under a decoy) is made inert, with only
  // a link to open it in its own tab. Frames of our own pages are fine.
  function framedByOtherSite(){
    if (window.top === window.self) return false;
    try { return window.top.location.origin !== window.location.origin; } catch (e){ return true; } // cross-origin parents can't be read
  }
  function blockForeignFrame(){
    if (!framedByOtherSite()) return false;
    for (const el of document.body.children) el.inert = true;
    const box = document.createElement("div");
    box.setAttribute("role", "alert");
    box.style.cssText = "position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;background:var(--bg, #0a0d14);color:var(--text, #fff);font:16px/1.5 var(--font-sans, sans-serif);";
    const link = document.createElement("a");
    link.href = window.location.href; link.target = "_blank"; link.rel = "noopener";
    link.textContent = "Open Rally Flag";
    link.style.cssText = "color:var(--accent-text, #7dd3fc);font-weight:600;";
    const msg = document.createElement("p");
    msg.style.margin = "0";
    msg.textContent = "Rally Flag can't be used inside another website.";
    box.append(msg, link);
    document.body.appendChild(box);
    // Anything a page adds later (toasts, dialogs) is inert too.
    new MutationObserver(list => { for (const m of list) for (const n of m.addedNodes) if (n !== box && n.nodeType === 1) n.inert = true; }).observe(document.body, { childList: true });
    document.documentElement.classList.remove("rf-boot"); // show the notice at once
    return true;
  }

  // ---------------- quick search ----------------
  // "/" (Ctrl/⌘+K anywhere, and the only key on the Locker, whose own "/"
  // focuses its search box) or the bar's search button opens a box that
  // finds any page in the menu, raid or dungeon guide and encounter, God
  // Roll weapon, build, armor set or code (assets/search-index.js,
  // tools/build-search-index.js, loaded the first time it opens), plus a
  // "Search all weapons" link into Weapon Lookup. Results are real links
  // (Ctrl/⌘-click opens a tab); arrows move between them.
  const EXTRA_PAGES = [["Home", "index.html"], ["FAQ", "faq.html"], ["Privacy", "privacy.html"], ["Raids", "raids.html"], ["Dungeons", "dungeons.html"]];
  const fold = t => String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();
  let qsEntries = null;
  function qsList(){
    if (qsEntries && !(window.RallyFlagSearchIndex && !qsEntries.full)) return qsEntries;
    const pages = NAV_ITEMS.filter(i => i.group !== "debug").map(i => [i.label, "Page", i.href, ""]).concat(EXTRA_PAGES.filter(([, h]) => !NAV_ITEMS.some(i => i.href === h)).map(([l, h]) => [l, "Page", h, ""]));
    qsEntries = pages.concat(window.RallyFlagSearchIndex || []).map(([title, kind, url, words]) => ({ title, kind, url, t: fold(title), w: fold(words + " " + kind) }));
    qsEntries.full = !!window.RallyFlagSearchIndex;
    return qsEntries;
  }
  // Every word typed must start a word of the title or its extra words;
  // title matches rank first, then pages and guides.
  function qsFind(q){
    const terms = fold(q).split(" ").filter(Boolean);
    if (!terms.length) return [];
    const starts = (text, term) => (" " + text).includes(" " + term);
    const out = [];
    for (const e of qsList()){
      if (!terms.every(t => starts(e.t, t) || starts(e.w, t))) continue;
      let score = terms.filter(t => starts(e.t, t)).length * 10;
      if (e.t.startsWith(terms.join(" "))) score += 25;
      if (e.t === terms.join(" ")) score += 40;
      if (e.kind === "Page") score += 6; else if (/guide$/.test(e.kind)) score += 4;
      out.push([score, e]);
    }
    return out.sort((a, b) => b[0] - a[0] || a[1].title.length - b[1].title.length).slice(0, 12).map(x => x[1]);
  }
  function qsEsc(s){ return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
  function qsRender(){
    const q = $qs("qs-input").value.trim(), hits = q ? qsFind(q) : qsList().filter(e => e.kind === "Page");
    const weapons = q.length >= 2 ? '<li><a class="qs-item qs-more" href="weapons.html?q=' + encodeURIComponent(q) + '"><span class="qs-title">Search all weapons for “' + qsEsc(q) + '”</span><span class="qs-kind">Weapon Lookup</span></a></li>' : "";
    $qs("qs-list").innerHTML = hits.map(e => '<li><a class="qs-item" href="' + qsEsc(e.url) + '"><span class="qs-title">' + qsEsc(e.title) + '</span><span class="qs-kind">' + qsEsc(e.kind) + "</span></a></li>").join("") + weapons;
    $qs("qs-heading").textContent = q ? "" : "Pages";
    $qs("qs-heading").hidden = !!q;
    $qs("qs-status").textContent = q ? (hits.length ? hits.length + (hits.length === 1 ? " result" : " results") : "No matches") + (weapons ? ", and a weapon search" : "") : "";
  }
  const $qs = id => document.getElementById(id);
  function qsLoadIndex(){
    if (window.RallyFlagSearchIndex || $qs("qs-index")) return;
    const s = document.createElement("script");
    s.id = "qs-index"; s.src = "assets/search-index.js";
    s.onload = () => { qsEntries = null; if ($qs("qs") && $qs("qs").open) qsRender(); };
    document.head.appendChild(s);
  }
  function qsBuild(){
    if ($qs("qs")) return;
    const d = document.createElement("dialog");
    d.className = "qs"; d.id = "qs"; d.setAttribute("aria-label", "Search Rally Flag");
    d.innerHTML = '<div class="qs-box">' +
      '<div class="qs-field">' + SEARCH_ICON_SVG + '<input type="search" id="qs-input" aria-label="Search Rally Flag" aria-describedby="qs-help" placeholder="Raids, encounters, weapons, builds, codes…" autocomplete="off" spellcheck="false" enterkeyhint="go">' +
      '<button type="button" class="qs-close" id="qs-close">Close</button></div>' +
      '<p class="qs-heading" id="qs-heading">Pages</p>' +
      '<ul class="qs-list" id="qs-list"></ul>' +
      '<p class="qs-help" id="qs-help">↑ ↓ to move, Enter to open, Esc to close</p>' +
      '<p class="sr-only" id="qs-status" aria-live="polite"></p></div>';
    document.body.appendChild(d);
    const input = $qs("qs-input");
    input.addEventListener("input", qsRender);
    const items = () => [...d.querySelectorAll(".qs-item")];
    d.addEventListener("keydown", e => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && !(e.key === "Enter" && e.target === input)) return;
      const list = items(), at = list.indexOf(document.activeElement);
      if (e.key === "Enter"){ if (list[0]){ e.preventDefault(); list[0].click(); } return; }
      e.preventDefault();
      if (e.key === "ArrowDown") (list[at + 1] || list[0] || input).focus();
      else if (at <= 0) input.focus(); else list[at - 1].focus();
    });
    // A plain click on a result closes the box (a same-page #link needs it);
    // a click outside the box closes it too.
    d.addEventListener("click", e => {
      if (e.target === d) return d.close();
      const a = e.target.closest(".qs-item");
      if (a && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) d.close();
    });
    $qs("qs-close").addEventListener("click", () => d.close());
    d.addEventListener("close", () => { const b = $qs("nav-search-btn"); if (b && d.dataset.from === "button") b.focus(); });
  }
  function qsOpen(from){
    qsBuild(); qsLoadIndex();
    const d = $qs("qs");
    if (d.open) return;
    d.dataset.from = from || "";
    $qs("qs-input").value = ""; qsRender();
    d.showModal(); $qs("qs-input").focus();
  }
  function setupQuickSearch(){
    if (document.body.getAttribute("data-nav") === "standalone") return;
    const btn = $qs("nav-search-btn");
    if (btn) btn.addEventListener("click", () => qsOpen("button"));
    const onLocker = !!document.getElementById("locker-app");
    document.addEventListener("keydown", e => {
      const t = e.target, typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      const ctrlK = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
      const slash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !typing && !onLocker;
      if (!ctrlK && !slash) return;
      if (document.querySelector("dialog[open]:not(#qs)")) return; // another popup is open
      e.preventDefault(); qsOpen("key");
    });
  }

  // Skeleton loader markup for pages waiting on Bungie: the status line
  // (html, already escaped; a live status) above grey shapes of what's
  // coming: a banner, a heading and a grid of cards (with art), or rows.
  // One beat on something that just worked (theme.css "Motion"; skipped
  // when the visitor asks for less motion, as the CSS only runs then).
  window.rallyFlagPulse = el => {
    if (!el) return;
    el.classList.remove("rf-pulse"); void el.offsetWidth; el.classList.add("rf-pulse");
    el.addEventListener("animationend", function done(e){
      if (e.target === el){ el.classList.remove("rf-pulse"); el.removeEventListener("animationend", done); }
    });
  };
  // An on/off switch (theme.css "Switch"): a real <button role="switch">,
  // its label inside so the whole thing is one tap target and one name.
  // Pages keep their own id/class to find it and re-render it after a tap.
  window.rallyFlagSwitch = ({ id = "", cls = "", on = false, label = "" } = {}) =>
    '<button type="button" role="switch" class="rf-switch' + (cls ? " " + cls : "") + '"' + (id ? ' id="' + id + '"' : "") + ' aria-checked="' + !!on + '">' +
    '<span class="rf-switch-track" aria-hidden="true"><span class="rf-switch-thumb"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></span></span>' +
    (label ? '<span class="rf-switch-label">' + label + "</span>" : "") + "</button>";
  window.rallyFlagSkeleton = ({ html = "Loading…", banner = true, heading = true, cards = 6, art = true, grid = "skel-grid", rows = 0 } = {}) => {
    const card = '<div class="skel-card panel-card">' + (art ? '<div class="skel skel-art"></div>' : '<div class="skel skel-line w40" style="margin-top:18px"></div>') +
      '<div class="skel skel-line big"></div><div class="skel skel-line w80"></div><div class="skel skel-line w60"></div></div>';
    return '<div class="skel-wrap" aria-busy="true"><p class="skel-text" role="status">' + html + "</p>" +
      '<div aria-hidden="true">' + (banner ? '<div class="skel skel-banner"></div>' : "") + (heading && (cards || rows) ? '<div class="skel skel-heading"></div>' : "") +
      (cards ? '<div class="' + grid + '">' + card.repeat(cards) + "</div>" : "") +
      (rows ? '<div class="skel-rows">' + Array.from({ length: rows }, (_, i) => '<div class="skel skel-line ' + ["w80", "w60", "w40"][i % 3] + '"></div>').join("") + "</div>" : "") + "</div></div>";
  };

  // Faster page changes (Chrome/Edge; others ignore it): hovering or
  // pressing a link to one of our pages starts loading it. Plain content
  // pages are prerendered (ready to show at once); pages that look up a
  // player, need sign-in or call Bungie on load are only prefetched (the
  // HTML), so nothing runs for a page that isn't opened.
  const LIVE_PAGES = ["locker", "your-week", "report", "wrapped", "pvp", "seals", "weapons", "oauth-callback", "this-week", "index", "tracker", "vendors", "distortions"];
  function setupSpeculation(){
    if (!(HTMLScriptElement.supports && HTMLScriptElement.supports("speculationrules"))) return;
    const root = new URL("./", document.baseURI).pathname; // the site's folder (404.html sets <base>)
    const ours = { href_matches: { pathname: root + "*" }, relative_to: "document" };
    const notNewTab = { not: { selector_matches: "[target=_blank], [download], [rel~=nofollow]" } };
    const live = { or: [{ href_matches: { pathname: root } }].concat(LIVE_PAGES.map(p => ({ href_matches: { pathname: root + p + ".html" } }))) };
    const rules = {
      prerender: [{ where: { and: [ours, notNewTab, { not: live }] }, eagerness: "moderate" }],
      prefetch: [{ where: { and: [ours, notNewTab, live] }, eagerness: "moderate" }]
    };
    const s = document.createElement("script");
    s.type = "speculationrules";
    s.textContent = JSON.stringify(rules);
    document.head.appendChild(s);
  }

  // Cloudflare Web Analytics — cookieless, no visitor data stored beyond
  // aggregate counts (matches privacy.html's existing "no stored user
  // data" claim). Only loads on the real domain so dev/testing traffic
  // doesn't skew the real site's numbers.
  function setupAnalytics(){
    if (window.location.hostname !== "rallyflag.gg") return;
    const script = document.createElement("script");
    script.type = "module";
    script.src = "https://static.cloudflareinsights.com/beacon.min.js";
    script.setAttribute("data-cf-beacon", '{"token": "88388f52592a4b29aeb836f383009636"}');
    document.head.appendChild(script);
  }

  function buildNav(){
    const activeGroup = document.body.getAttribute("data-nav-group") || "";
    const standalone = document.body.getAttribute("data-nav") === "standalone";
    const container = document.getElementById("site-nav");
    if (!container) return;

    // Every section is rendered expanded (no collapsing) so any page is
    // a single tap from the menu button; theme.css lays the sections out
    // as columns on wide screens and stacks them on phones.
    const linksHtml = NAV_SECTIONS.map(section => {
      return (
        '<div class="nav-menu-section">' +
          '<div class="nav-menu-section-label">' + section.label + '</div>' +
          section.items.map(item =>
            '<a href="' + item.href + '"' + (item.group === activeGroup ? ' class="active" aria-current="page"' : '') + '>' + item.label + '</a>'
          ).join("") +
        '</div>'
      );
    }).join("");

    // First thing Tab reaches: jumps past the nav to the page's <main>.
    // Handled in script (focus + scroll) so the URL doesn't gain a
    // #main-content hash, which some pages use for their own deep links.
    const skipLink = document.getElementById("main-content")
      ? '<a class="skip-link" href="#main-content">Skip to main content</a>' : '';

    container.innerHTML = skipLink +
      '<nav class="site-nav">' +
        '<div class="nav-links-wrap">' +
          (standalone ? "" :
            '<button class="nav-links-btn" id="nav-links-btn" title="Menu" aria-label="Site menu">' + MENU_ICON_SVG + '</button>' +
            // Panel sits right after its button (it's absolutely positioned,
            // so this doesn't move it) so Tab goes from the button into the links.
            '<div class="nav-links-panel" id="nav-links-panel" style="--nav-cols:' + NAV_SECTIONS.length + '">' + linksHtml + '</div>') +
          (standalone ? '<span class="brand">' : '<a href="index.html" class="brand">') + '<span class="brand-mark"></span><span class="brand-name">RALLY FLAG</span>' + (standalone ? "</span>" : "</a>") +
        '</div>' +
        '<div class="nav-right-wrap">' +
          (standalone ? "" :
            '<button type="button" class="nav-icon-btn" id="nav-search-btn" aria-haspopup="dialog" aria-label="Search Rally Flag" title="Search (/ or Ctrl+K)">' + SEARCH_ICON_SVG + "</button>" +
            '<a class="nav-icon-btn" href="' + DISCORD_INVITE_URL + '" target="_blank" rel="noopener" title="Join the Discord">' + DISCORD_ICON_SVG + '</a>' +
            '<a class="nav-icon-btn" href="' + KOFI_URL + '" target="_blank" rel="noopener" title="Support us on Ko-fi">' + KOFI_ICON_SVG + '</a>') +
          '<div class="nav-menu-wrap">' +
            '<button class="nav-menu-btn" id="nav-menu-btn" title="Settings" aria-label="Settings">' +
              '<span class="nav-menu-gear">' + SETTINGS_ICON_SVG + '</span>' +
              '<span class="nav-menu-icon" id="nav-menu-icon"></span>' +
            '</button>' +
            buildMenuPanel() +
          '</div>' +
        '</div>' +
      '</nav>';

    // Both dropdowns share one open/close path so aria-expanded always
    // matches what's on screen, only one is open at a time, and Escape /
    // clicking outside / tabbing out all close them the same way.
    const skip = container.querySelector(".skip-link");
    if (skip){
      skip.addEventListener("click", (e) => {
        const main = document.getElementById("main-content");
        if (!main) return;
        e.preventDefault();
        main.focus({ preventScroll: true });
        main.scrollIntoView();
      });
    }

    const menus = [
      { btn: document.getElementById("nav-links-btn"), panel: document.getElementById("nav-links-panel") },
      { btn: document.getElementById("nav-menu-btn"), panel: document.getElementById("nav-menu-panel") }
    ].filter(menu => menu.btn); // standalone pages have no site menu
    function setMenuOpen(menu, open){
      menu.panel.classList.toggle("open", open);
      menu.btn.setAttribute("aria-expanded", String(open));
    }
    menus.forEach(menu => {
      menu.btn.setAttribute("aria-controls", menu.panel.id);
      menu.btn.setAttribute("aria-expanded", "false");
      menu.btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const open = !menu.panel.classList.contains("open");
        menus.forEach(other => { if (other !== menu) setMenuOpen(other, false); });
        setMenuOpen(menu, open);
      });
      // Tabbing past the last item (or Shift+Tabbing above the button)
      // closes the panel. A null relatedTarget is a click on a non-
      // focusable spot inside the panel, so that leaves it open.
      [menu.btn, menu.panel].forEach(el => el.addEventListener("focusout", (e) => {
        const next = e.relatedTarget;
        if (next && !menu.btn.contains(next) && !menu.panel.contains(next)) setMenuOpen(menu, false);
      }));
    });
    document.addEventListener("click", (e) => {
      menus.forEach(menu => {
        if (!menu.panel.contains(e.target) && !menu.btn.contains(e.target)) setMenuOpen(menu, false);
      });
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      menus.forEach(menu => {
        if (!menu.panel.classList.contains("open")) return;
        setMenuOpen(menu, false);
        menu.btn.focus();
      });
    });

    document.querySelectorAll(".mode-option").forEach(el => {
      el.addEventListener("click", () => applyModePref(el.dataset.modePref));
    });
    document.querySelectorAll(".element-swatch").forEach(el => {
      el.addEventListener("click", () => applyTheme(el.dataset.theme));
    });
  }

  // ---------------- Bungie maintenance notice ----------------
  // During Bungie's maintenance its API answers every call with
  // ErrorStatus "SystemDisabled" (ErrorCode 5). The site itself stays up,
  // so rather than each page showing its own error, watch Bungie's replies
  // here (nav.js loads before every page's own code) and, the first time
  // one says so, explain it in a notice fixed to the bottom of the screen
  // (fixed, so nothing on the page moves). Dismissed notices stay away for
  // 30 minutes. ?maintenance shows it, for checking how it looks.
  const MAINT_DISMISS_KEY = "rallyflag_maintenance_dismissed";
  function showMaintenanceNotice(){
    if (document.getElementById("bungie-maintenance")) return;
    let dismissed = 0;
    try { dismissed = +sessionStorage.getItem(MAINT_DISMISS_KEY) || 0; } catch (e) {}
    if (Date.now() - dismissed < 30 * 60 * 1000 && !/[?&]maintenance\b/.test(location.search)) return;
    const box = document.createElement("div");
    box.id = "bungie-maintenance";
    box.className = "maint-notice";
    box.setAttribute("role", "status");
    box.innerHTML =
      '<p><strong>Bungie\'s servers are down for maintenance.</strong> ' +
        "Anything that needs live Destiny data (sign-in, vendors, what you own, the Locker) will work again when Bungie finishes. " +
        "Guides, rotations and the rest of Rally Flag work as normal. " +
        '<a href="https://x.com/BungieHelp" target="_blank" rel="noopener">Updates from Bungie Help<span class="sr-only"> (opens in a new tab)</span></a></p>' +
      '<button type="button" class="maint-close" aria-label="Dismiss this notice">×</button>';
    box.querySelector(".maint-close").addEventListener("click", () => {
      try { sessionStorage.setItem(MAINT_DISMISS_KEY, String(Date.now())); } catch (e) {}
      box.remove();
    });
    document.body.appendChild(box);
  }
  function watchForMaintenance(){
    const realFetch = window.fetch;
    if (!realFetch) return;
    window.fetch = function(input){
      const pending = realFetch.apply(this, arguments);
      const url = typeof input === "string" ? input : (input && input.url) || "";
      if (url.indexOf("bungie.net/Platform/") !== -1){
        pending.then(res => {
          // Maintenance replies are small errors; don't re-read big profiles.
          const len = +res.headers.get("content-length");
          if (res.ok && !(len > 0 && len < 4096)) return;
          res.clone().json().then(data => {
            if (data && (data.ErrorCode === 5 || data.ErrorStatus === "SystemDisabled")) showMaintenanceNotice();
          }).catch(() => {});
        }).catch(() => {});
      }
      return pending;
    };
    if (/[?&]maintenance\b/.test(location.search)) showMaintenanceNotice();
  }

  watchForMaintenance();
  setupPWA();
  blockForeignFrame();
  setupSpeculation();
  setupAnalytics();
  buildNav();
  setupQuickSearch();
  applyTheme(getStoredTheme());
  applyModePref(getStoredModePref());
  // In Auto, follow the device live (e.g. an OS that switches at sunset).
  if (systemLightQuery){
    const onSystemChange = () => { if (currentModePref === "auto") applyModePref("auto"); };
    if (systemLightQuery.addEventListener) systemLightQuery.addEventListener("change", onSystemChange);
    else if (systemLightQuery.addListener) systemLightQuery.addListener(onSystemChange);
  }

  ensureAuthReady().then(() => {
    renderAuthSection();
    RallyFlagAuth.onChange(renderAuthSection);
  }).catch(() => {});
})();

// The swaying flag (.rf-flag-loop) holds its first frame for reduced motion.
(function(){
  if (!window.matchMedia || !window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.querySelectorAll("video.rf-flag-loop").forEach(v => { v.removeAttribute("autoplay"); v.pause(); });
})();
