# Loadout sync (Cloudflare Worker + D1)

Keeps each signed-in player's Locker loadouts and Favorite/Junk tags on Cloudflare, under their
Destiny account id, so they survive clearing site data and show up on every
device where they sign in. The Locker calls
`https://rallyflag-sync.rallyflag.workers.dev/loadouts/<destinyMembershipId>`
(`SYNC_URL` in `assets/locker.js`).

## What it stores

One row per Destiny account: the loadout list (names, item instance ids and
hashes, subclass/artifact/mod/shader/ornament plug hashes, timestamps), recent
deletions, Favorite/Junk tags (item instance id, tag, when it was set;
removed tags kept 60 days), a version number and when it was last saved. No names, emails
or tokens. The player's Bungie sign-in token is sent with each request so
the worker can ask Bungie which account it belongs to; it is used for that
one check (remembered for 10 minutes under a SHA-256 hash of the token) and
never stored or logged.

Share links (`locker.html?share=<id>`) live in a second table, `shares`:
one row per link, holding a copy of that one loadout (name, class, item
hashes, subclass/artifact/mod/shader/ornament plug hashes; no item instance
ids), when it was made, and a SHA-256 of the sharer's Destiny account id
(only so "Delete my share links" can find them; never returned). Opening a
link needs no sign-in; making or deleting them does. Up to 200 links per
account, 16KB each.

## Setup (Cloudflare dashboard, about 5 minutes)

1. **Create the database.** Storage & Databases → D1 SQL Database →
   Create → name it `rallyflag-sync` → Create.
2. **Create the table.** Open the database → Console, paste this and run it:

   ```sql
   CREATE TABLE loadouts (
     membership_id TEXT PRIMARY KEY,
     data TEXT NOT NULL,
     version INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE TABLE shares (
     id TEXT PRIMARY KEY,
     owner TEXT NOT NULL,
     data TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );
   CREATE INDEX shares_owner ON shares (owner);
   ```

   (Added later: if `loadouts` already exists, run just the `shares` table
   and index.)

   **Wrapped tally (added 2026-12):** run this too (or on its own if the
   other tables exist):

   ```sql
   CREATE TABLE wrapped (
     year INTEGER NOT NULL,
     who TEXT NOT NULL,
     raid_clears INTEGER NOT NULL,
     dungeon_clears INTEGER NOT NULL,
     hours INTEGER NOT NULL,
     pvp_matches INTEGER NOT NULL,
     pvp_kd REAL NOT NULL,
     trials_wins INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (year, who)
   );
   ```
3. **Create the worker.** Workers & Pages → Create → Create Worker
   ("Hello World") → name it `rallyflag-sync` → Deploy.
4. **Paste the code.** Edit code → replace everything with `worker.js` →
   Deploy.
5. **Connect the database.** The worker → Settings → Bindings → Add →
   D1 database → Variable name `DB`, database `rallyflag-sync` → Save (it
   redeploys).
6. **Check it.** Open `https://rallyflag-sync.rallyflag.workers.dev/loadouts/1`
   in a browser: you should see `{"error":"This service is only for Rally
   Flag."}` (a browser tab sends no Rally Flag origin). That means it's
   running.

If the worker gets a different address, update `SYNC_URL` in
`assets/locker.js`.

## Limits

Free plan: D1 allows 5 million row reads and 100,000 row writes a day; the
Locker writes once per change (about a second after it) and reads on load
and when the tab comes back (at most once a minute). Each account's data is
capped at 256KB (a few hundred loadouts).

The Wrapped tally (`wrapped` table) holds, per player and year, a
SHA-256 of "rallyflag-wrapped:<year>:<platform>:<account id>" (the id
itself isn't stored) and six numbers from their public Bungie stats (raid
clears, dungeon clears, hours, PvP matches, PvP K/D, Trials wins), so
Wrapped can say "more raid clears than X% of players". No names.

## API

    GET /loadouts/<id>  → { version, loadouts, deleted, tags }
    PUT /loadouts/<id>  { base, loadouts, deleted, tags } → { version } or 409 + the newer copy
    DELETE /loadouts/<id>  → { version: 0 } (row removed; the Locker's "Delete all my saved loadouts")

    POST /shares/<id>  { loadout } → { id }   (the same loadout again → the same id)
    GET /shares/<id>  → { count }
    DELETE /shares/<id>  → { deleted }   ("Delete my share links": every link stops working)
    GET /share/<shareId>  → { loadout, created } or 404   (no sign-in)
    POST /wrapped/tally  { year, type, id, raidClears, dungeonClears, hours, pvpMatches, pvpKd, trialsWins }
                         → { n, percent }   (no sign-in; percent null under 30 players)

Requests need an Origin of coopgg.github.io, rallyflag.gg or
www.rallyflag.gg, and all but `GET /share/…` need
`Authorization: Bearer <Bungie access token>`.
