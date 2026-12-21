# CANStream website

The CANStream app's drives, cars, tracks and settings in a browser, at canstream.danwils.com, plus
sharing drives and cars with other people who sign in, and watching a drive while it is recorded.
Everything is behind a sign-in. Plan and later steps (admin): `docs/plans/2026-12-20-canstream-web.md`.

- React 18 + TypeScript + Vite, react-router, plain Leaflet with OpenStreetMap tiles.
- No backend of its own. The registry's app API (`/api/app/*`, the one the phone uses) serves
  the data. The chart's ingress routes `/api/app` on the site's host to the registry, so the
  site and the API share an origin.
- Sign-in uses authentik's `phone-gateway` provider: a public client with PKCE and rotating
  refresh. Discovery sends no CORS headers, so the image is given the endpoints and writes them
  to `/config.json` when it starts (`CANSTREAM_*` variables, `nginx/`).
- Refresh runs once at a time across tabs (Web Locks), because the provider replaces the
  refresh token on every use.
- The provider's revoke endpoint sends no CORS headers either (its exchange endpoint does), so
  sign-out sends the revoke call as `no-cors`. The fake sign-in server in `stack/` answers the
  same way.
- A car's save sends every field, as the registry's VehicleIn takes them. The registry keeps a
  field a client leaves out, because the phone's save never sends `notes`.
- A CAN filter saved here reaches the dongle only when the car is next picked in the app: the
  app copies it to the dongle on that pick, not when its car list refreshes.
- Sharing is view only: one drive, or every drive of a car, past and new. The registry decides who
  reads what in one place (`services/registry/app/services/sharing.py`) and answers 404 for a drive
  the caller may not see. A drive still recording is readable only through a share with "Let them
  watch while you drive"; the other shares open it once it is over (`waiting` in `/shares`).
- The registry also takes the owner's privacy zones out of the route and out of the summary's
  corners, braking and hits before anyone else gets them; the site never receives those points.
  What a zone hides is wider than the circle on the map and off-centre (`hidden_area`), by a shift
  the API doesn't return. Totals (distance, speeds) stay whole.
- The zone map takes a place only from zoom 12 on: further out a click zooms in instead, and a new
  zone has no pin until then.
- A drive still recording opens as the live view (`src/pages/LiveDrive.tsx`), fed by the registry's
  event stream `GET /sessions/{id}/live` (`services/registry/app/services/live.py` says what it
  sends). It is read with `fetch`, not `EventSource`, which can't send the sign-in. The registry ends
  a stream with `renew` when the sign-in it began with runs out; the page then connects again with a
  fresh one and shows nothing of it. A stream that stops without an `end` is a lost connection.
- A live page holds what `/track` would give at that moment, so it turns into the drive's own page
  without a jump when the drive ends. Its summary is asked for every 10 s until it is there.
- `useRecordingWatch` (in `App.tsx`) asks every 20 s, while the tab is in view, which drives are being
  recorded: the red dot at Drives, the "Live now" strip, and the list's own update all come from it.
- The Drives page asks for `whose=all`. `/sessions` without `whose` still lists only the caller's
  own drives, which is what the phone app calls.
- On a phone, `table.drives` rows become cards: a cell's `data-label` is its label there, and a cell
  without one takes the full width.
- The router is a data router (`createBrowserRouter` in `main.tsx`), so the car editor can hold
  back navigation while it has unsaved changes (`useBlocker`).

## Develop

```bash
npm ci
npm run dev        # http://localhost:5173, API proxied to localhost:8088 (vite.config.ts)
```

`npm run dev` needs an API and a sign-in server. The test stack below provides both, and
`public/config.json` points at its sign-in server.

## Tests

| Command | What it runs |
|---|---|
| `npm test` | Unit tests (vitest): formatting, moments, colour scales, sign-in and refresh, CAN filters as the app reads them, road-scale dates, track outlines, when a share ends, the live stream cut anywhere and what the live page works out from it |
| `npm run test:e2e` | Browser tests on the built site. The API answers come from `e2e/fixtures/`, recorded from the real stack. Cars, road scales, phone keys, shares and zones change as the page writes them (`e2e/support.ts`), and each test can see what was sent. These tests cover states the stack can't easily reach: servers down, refusals, long lists, a sign-in that won't hold, a phone-width window, an OpenStreetMap search (a handwritten answer, `e2e/fixtures/discover.json`). The live view's tests (`e2e/live.spec.ts`) stream to the page from a small server they control (`e2e/live-server.ts`): a quiet phone, a lost connection, no GPS fix, a car out of sight, the end |
| `npm run test:stack` | Browser tests against the real stack: sign-in, refresh, the registry refusing an expired access, revocation, the loop guard, sign-out, two users kept apart, a real delete, a car edit followed by a phone-style save, road-scale entries, the seeded tracks, an upload-key revoke; and with a second browser signed in as the other user, sharing a drive and a car, stopping, hiding, and what a privacy zone takes out. `watch-live.spec.ts` then records drives as they happen (`stack/seed/record.py`) and watches them: through a gap and a renewed sign-in to the end, and as the other user from where the car leaves a privacy zone until sharing stops |

The real stack is `stack/` (docker compose, project `canstream-web-stack`). It contains:

- db: TimescaleDB on Postgres 16;
- registry and drive-summary, built from this repo;
- a fake sign-in server, `stack/fake-oidc`. It signs in without a login screen, gives 40 s
  access, and takes test controls under `/control/*`;
- the site image;
- a front proxy on http://localhost:8088.

```bash
stack/stack.sh up     # build, start from empty, seed synthetic drives, cars, phones, tracks, shares and zones (stack/seed/seed.py)
npm run test:stack    # changes the stack: run `up` again before a second run
stack/stack.sh down   # remove it, volumes included
```

To watch a drive by hand, record one into the running stack (`stack/seed/record.py` has the options):

```bash
docker compose -f stack/docker-compose.yml exec -e PYTHONPATH=/app registry \
  python /stack/seed/record.py drive my-drive --so-far 60 --seconds 300 --gap 120 40
docker compose -f stack/docker-compose.yml exec -e PYTHONPATH=/app registry \
  python /stack/seed/record.py end my-drive
```

Re-record the mocked tests' fixtures after an API change, from a freshly seeded stack:
`node stack/record-fixtures.mjs`. The stack never calls OpenStreetMap: track search is tested
only in the mocked tests.

## Release

Build images from a clean clone of the pushed commit, not from the working tree:

```bash
d=$(mktemp -d) && git clone -q https://github.com/dwilson2547/robo-services "$d" && cd "$d" && git checkout <commit>
tag=$(date +%Y%m%d)-web-v1
docker build -t dwilson2547/robo-services-canstream-web:$tag services/canstream_web \
  && docker push dwilson2547/robo-services-canstream-web:$tag
```

Then set `canstreamWeb.image.tag` in `helm/robo-services/values.yaml` and push. Argo deploys
the `robo-services` app; refresh it and watch the rollout. The site needs the registry
version that has the shares, zones and `whose` routes (`registry.image.tag` `20261220-share-v1` or
later).
