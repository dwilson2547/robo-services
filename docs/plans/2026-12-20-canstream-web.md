# CANStream website

Status 2026-12-21: steps 1 to 4 deployed at `canstream.danwils.com` (site and registry `20261221-live-v1`).
The user checked step 1 with their own account. Step 4 still has to be watched on a real drive in prod; step 5
waits for the user's go. The mockup (a design canvas the user reviewed on 2026-12-20, private to them) was approved as
drawn, with the decisions below.

## What it is

The CANStream app's features on a big screen, plus two things the app doesn't have: watching a drive
live, and sharing drives with other people. Pages, in the mockup's order: Drive (the main screen), Live,
Drives, the Share dialog, Sharing (with privacy zones), Cars. Tracks, Settings and Admin aren't drawn and
follow the same layout.

## Decisions

The user's (2026-12-20):

- **Everything is behind a login.** No anonymous access, so no "anyone with the link" shares: a drive's
  link only opens for people who already have access.
- **No race work for now** (laps, delta, sectors): there's no real lap data to design against yet.
- **Host: `canstream.danwils.com`.** The site will probably replace the registry later; for now the
  registry stays as it is (its admin UI and hosts are untouched).
- Tracks, Settings and Admin follow the drawn layout and needn't be drawn first.

Proposed here and agreed with the user's go on step 1 (2026-12-20):

- **Code home: `services/canstream_web/`** in this repo: the API, the site and the chart Argo already
  deploys sit together, and if the site replaces the registry later, that's a move inside one repo. It
  follows this repo's rules: neutral test coordinates, no places in code, tests or docs.
- **The registry stays the API and the owner of the data.** The site's backend changes are additions to
  it (new tables through Alembic, new routes, the share checks), not a second service on its database.
  Nothing existing changes for the phone app.
- **Sign-in: the same authentik application as the phone app** (the `phone-gateway` provider, a public
  client), with the site's address added to its redirect URIs in
  `infra/cluster-config/authentik/blueprints/phone-gateway.yaml`. Why: the registry's token check
  (`app/auth.py`) then works unchanged; the login gate is the same group (`phone-gateway-users`); and a
  drive's owner is matched by `sessions.user_sub`, which is per provider (`sub_mode: hashed_user_id`,
  `issuer_mode: per_provider`), so the same provider is what guarantees the site sees the same `sub` as
  the app.
- **One address for site and API:** the `canstream.danwils.com` ingress sends `/api/app` to the registry
  and everything else to the site's container, so the browser makes same-origin calls (no CORS).
- **Stack: what the registry's UI already uses** (React 18, Vite, TypeScript, react-router, Leaflet),
  built into a small static-file image.

## Steps

Each step ends deployed and checked in a browser with the user's account, before the next one starts.

### 1. The site, sign-in, Drives and the Drive page

- `services/canstream_web/`: the app shell (top bar, navigation), sign-in (authorization code with
  PKCE, silent refresh), Drives (your drives, newest first, filters), the Drive page (map coloured by
  speed, road or G-force; the timeline with one cursor across map and charts; Moments; summary, road,
  G-force and details), Delete drive with a confirmation.
- Data: `/me`, `/vehicles`, `/sessions`, `/sessions/{id}/summary` and `/sessions/{id}/track`, as the app
  uses them. The track carries every per-second series the timeline and the cursor readout draw, so
  `/frames` isn't used and no new per-second route was needed. Added to the registry, additively: one
  drive by id (`GET /sessions/{id}`, for a drive opened by its link), a `vehicle_id` filter on
  `/sessions`, and the road shares in the list's headline (for the list's road bar).
- Deploy: an image (`dwilson2547/robo-services-canstream-web`), a Deployment, Service and public ingress
  in `helm/robo-services` (external-dns public label, cert-manager, the `pubsecure` entry point, like
  `registry-public-ingress.yaml`); the redirect URI in the `phone-gateway` blueprint.
- Tests: component tests for the units and colour scales; Playwright against the dev server with the
  API mocked from recorded responses (neutral coordinates); then the real-world run in prod with the
  user's account: sign in, open the Dec 17 Impala drive, compare its numbers with the phone's.
- Failure cases: signed out mid-session (re-sign-in, no lost page), API down (error state with retry),
  a drive still uploading (partial data shown as such), a drive with no summary yet.
- Done 2026-12-20: three test layers (unit; Playwright with the API mocked; Playwright against a local
  stack of the real registry, Postgres and a fake sign-in server, `services/canstream_web/README.md`), a
  correctness and a quality review, deployed. Two release snags, written up in
  `docs/issues/2026_12_20_canstream_web_first_release_snags.md`. Not done: the run with the user's
  account.

### 2. Cars, Tracks and Settings

- Cars: list and edit every field the app has (name, year, make, model, DBC as a searchable list, CAN
  filter), road-scale entries (factor 0.2–5 with inline errors, a from-date, a note; adding or removing
  re-rates the drives), delete with a confirmation. Routes exist.
- Tracks: find nearby or by ZIP, add; the app's routes exist.
- Settings: units, account, upload keys (the app's register/revoke routes; ⚠ unverified: whether a
  list route exists).
- Failure cases: a refused save keeps the form and shows why; removing a scale entry asks first.

Built 2026-12-20, as above, with what turned up on the way:

- There was no list route for upload keys: the registry gained `GET /api/app/devices` (the caller's
  phones, newest seen first, with when each registered its key).
- The phone's car save never sends `notes`, so a save from the phone wiped notes written on the site.
  The registry's car update now keeps a field a client leaves out (`exclude_unset`).
- A CAN filter saved on the site reaches the dongle only when the car is next picked in the app; the
  form says so. A DBC change applies to drives recorded after it.
- Deleting a car deletes its road-scale entries; its drives stay and go back to ×1 when next re-rated.
- Track search (OpenStreetMap) is tested only with a recorded answer: the stack never calls it.
- Tested: unit (CAN filter, road-scale dates, outlines), mocked browser tests (44 new), the real stack
  (4 new: a car edit then a phone-style save, road-scale entries, the tracks, an upload-key revoke),
  registry tests (2 new).

### 3. Sharing and privacy zones

Registry:

- `shares`: owner, a drive or a car, the person, `include_live`, `ends_at`, `revoked_at`, created-at.
  View only: people you share with can't edit, delete or share further.
- `privacy_zones`: owner, name, centre, radius.
- One access helper that every read route uses: the owner, or a share that is active (not revoked, not
  ended) on that drive or its car. Writes stay owner-only. A drive nobody may see answers 404, not 403.
- Zones trim every view but the owner's: route points inside a zone are dropped, and hits, corners and
  the per-second series there too. Summary figures stay whole.
- Routes: create, change and remove shares; list shared-by-me and shared-with-me; search people who have
  signed in (the registry's users table); zone create, edit, delete.
- Tests (testcontainers Postgres): owner, grantee, stranger, revoked, ended; a car share covering a drive
  recorded after it; zone trimming at the edge; and the failure cases: sharing with someone unknown,
  sharing a drive you don't own, a stranger guessing a drive id.

Site: the Share dialog, the Sharing page with the zone editor, "Shared with me" on Drives.

Needs from the user: a second account in `phone-gateway-users` for the real-world check (never another
user's account).

Built 2026-12-20, as above, with these choices:

- `GET /api/app/sessions` takes `whose` (`mine`, `shared`, `all`); without it the list stays the caller's
  own, which is what the phone asks for.
- A drive still recording is readable by someone else only through a share with `include_live`. Any other
  share opens it once it is over, and is marked `waiting` until then.
- What a zone hides covers its whole circle and reaches further: half its radius or 150 m, whichever is
  more, and off-centre by a shift drawn when the zone is made (`hidden_area` in
  `services/registry/app/services/sharing.py`). The Sharing page says so.
- The person a share is for can hide it from their own lists; the drive's link still opens.
- Shares and zones go along when a sign-in is merged with an older user of the same email, and so do the
  user's phones.
- On a phone's width the tables (Drives, Sharing, Settings) turn into cards.
- Tested: registry tests (32), unit, mocked browser tests, and the real stack with two people signed in.
- Deployed 2026-12-20 (`20261220-share-v1`, site and registry). Checked in prod with a second account that has
  nothing shared with it: it signs in, sees only its own empty pages, and every drive of someone else is "not
  found".
- Checked in prod 2026-12-21 with a real drive shared with that account, starting inside a zone: no route point,
  corner, braking or road hit from the hidden area reaches it, every other route point does, and the page offers
  neither Share nor Delete.

### 4. Live

- Registry: a server-sent-events route for a recording drive (`/sessions/{id}/live`), fed from the
  per-second `telemetry.vehicle_state` rows of that drive; the same access helper, plus `include_live` for
  people other than the owner; position withheld inside the owner's zones. When the drive ends, the
  stream says so and the page turns into the Drive page.
- Site: the Live page (map following the car, readings, the G-meter, road level, link state) and the
  "Live now" strip on Drives.
- How far behind the car the page runs, measured 2026-12-21 on the drives of the last 30 days: a second's row
  is written a median 5.4 to 6.1 s after it began, 95% of them mostly within 6 to 9 s. That is good enough;
  the raw telemetry topic isn't needed.
- Failure cases: the phone loses signal (the "no new data" state, then the gap fills in), the viewer's
  share is removed mid-drive (the stream closes), the drive ends.

Built 2026-12-21, as above, with these choices:

- A viewer is sent the drive so far, then each second that is new, changed or gone, so the page always holds
  what `/track` would give. The whole drive is worked out again when rows arrive: a second's g, road level and
  the axes under them change with the seconds after it.
- The stream ends with a reason: `over`, `gone` (deleted, or no longer shared) or `renew` (the viewer's sign-in
  ran out: the page connects again with a fresh one). One that stops without a reason is a lost connection.
- `GET /api/app/sessions` takes `recording=true` and says when a drive was last heard and, to its owner, who is
  watching. The site asks every 20 s while its tab is in view.
- A car inside a private place, or without a GPS fix for 5 s, is off the map for other people when the owner has
  privacy zones. The owner sees where it last had a fix. The readings then say they are as last seen, as they do
  when the phone is quiet.
- Left out: distance on the "Live now" strip, choosing which readings to show, anything for races.
- Update size on real drives: 2 to 3 rows and 200 to 300 bytes a second, 1.5 KB at most; a 33-minute drive so
  far is about 200 KB. The page redraws in 14 ms per second of a two-hour drive.

Deployed 2026-12-21: site and registry `20261221-live-v1` (no migration). Checked in prod the same day with a second
user: the stream of a finished drive comes through Traefik and Cloudflare as `text/event-stream`, uncompressed and
uncached, with its first bytes in 67 ms; an unknown drive is a 404; nothing says "live" while nobody records.
⚠ unverified: a real drive in prod, second by second, for its owner and for someone it is shared with. On the local
stack both work, also when the registry restarts while someone watches (the page is back about 2 s after it is up).

### 5. Admin (later)

The registry UI's pages (users, devices, DBCs, tracks) under Admin, for admins only. Once it matches the
registry UI, retiring that UI is the user's call (one UI per system).

## Not in this plan

Race sessions (laps, delta, sectors); downloads of drive data; "any signal" colouring on the map; the
phone app showing drives shared with you.
