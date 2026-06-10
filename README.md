# teamsideline

Read-only CLI + Google Calendar sync for [Team Sideline](https://teamsideline.com/) — pulls teams, rosters, calendars, and communications without an official API.

Team Sideline is ASP.NET WebForms with Telerik RadControls — no REST endpoints, just stateful postbacks and `__VIEWSTATE`. We harvest the hidden form tokens from `SignIn.aspx`, POST credentials with the right Telerik `_ClientState` JSON blobs, persist the session cookies, and parse subsequent pages with cheerio. No browser, no tunnel.

## Usage

### Read CLI (`ts`)

```
ts teams                       list your teams (deduped, current season first)
ts team <name|index>           team detail: announcements, events, roster, staff
ts roster <name|index>         just the roster
ts calendar                    current week's events with meet times and locations
ts comms                       received communications
ts comms sent                  sent communications
ts home                        home page agenda (next ~5 events)

Flags:
  --json                       machine-readable output
  --verbose                    debug to stderr
```

`<name>` matches case-insensitively on substring (e.g. `ts team falcons`), or pass the index from `ts teams`.

### GCal sync (`sync-gcal.mjs`)

```
node sync-gcal.mjs [flags]

Flags:
  --dry-run            don't write to GCal; print what would happen
  --prefix XX          title prefix (default from TS_GCAL_PREFIX env, or none)
  --calendar primary   target calendar id (default primary)
  --window-days N      only sync events within N days from now (default 60)
  --verbose            log debug to stderr
```

Pulls every "active" team (season label ending in current year or later), upserts each upcoming event into the target Google Calendar using a deterministic event id derived from the TS event URL — re-running is idempotent and self-healing.

Title format: `[XX] Game: Vs <opponent>` / `[XX] Tournament: …` / `[XX] Practice: …` when a prefix is set, otherwise `Game: …` / `Tournament: …` / `Practice: …`. The description carries the team name, home/visitor flag, any staff notes, and a link back to the TS event page.

The `[XX]` prefix is intended for households that tag calendar events with per-person initials (e.g. one parent's calendar holds events for multiple kids and the prefix marks who each event belongs to). Set `TS_GCAL_PREFIX` in `.env` to apply it without passing the flag every time. Leave it unset for an unprefixed title.

## Setup

`.env` in this directory:

```
TS_USERNAME=...@example.com
TS_PASSWORD=...
TS_GCAL_PREFIX=XX        # optional; per-person title prefix
```

Then:

```
pnpm install
node ts.mjs teams
node sync-gcal.mjs --dry-run
```

Google Calendar auth: the sync expects Google OAuth credentials to be present in your HTTP egress path. This codebase was developed against the [OneCLI gateway](https://www.onecli.sh/), which transparently injects Google credentials into outbound requests to `googleapis.com`. If you're not running it through OneCLI, you'll need to add your own Google OAuth handling around the `gfetch` wrapper. The sync targets the primary calendar by default; override with `--calendar <id>`.

## How it works

- `lib.mjs` — raw HTTP TeamSideline client. Cookie jar, manual redirect handling (so we capture every `Set-Cookie`), Telerik-aware form login (the email/password fields each need a JSON `_ClientState` blob mirroring their value), cheerio-based extractors for RadGrids (`ctl00_ContentUnit_*Grid_ctl00`), the home agenda (`table.rsAgendaTable`), and the week view (`div.rsApt`).
- `ts.mjs` — command dispatcher.
- `sync-gcal.mjs` — pulls active teams, walks each team's events grid, builds GCal event payloads in America/Chicago, upserts via deterministic ids. Uses a dedicated `undici.ProxyAgent` for Google calls because Node's built-in fetch reuses the proxy connection that was first opened for `teamsideline.com`, which the gateway then treats as a TS-host request and refuses to inject Google OAuth into.

## Auth flow

`connectAndLogin()` tries in order:

1. Cached cookies in `.cookies.json`, validated against `Home.aspx`.
2. Fresh form login using `TS_USERNAME`/`TS_PASSWORD`, then write cookies for next time.

The `Cit-SportsIdentity` cookie has a ~2-week TTL, so most runs skip the form post entirely.

## Idempotency

`sync-gcal.mjs` derives each GCal event id from `sha256(tsHref)`, so:

- Running it twice creates the event once; subsequent runs see it (404 → no, 200 → already there) and only PATCH when the summary, description, start, or end actually differ.
- If you delete an event manually, the next sync recreates it.
- If TS adds a new event, it gets created on the next sync.
- Past events (with a real `Results` value) are never touched.

## Limits

- Read-only against TS. Adding write operations (poll responses, sending comms) would need careful handling of `__VIEWSTATE` / `__EVENTVALIDATION` and the Telerik `_ClientState` hidden fields.
- Calendar shows the currently-visible week. To navigate weeks/months you'd POST the scheduler's prev/next event target — not yet wired up.
- Event durations on GCal are defaults: 120 min for Games/Tournaments, 90 min for Practices/Celebrations. TS doesn't surface an end time on most events.

## Files

```
ts.mjs           read CLI entrypoint
sync-gcal.mjs    TS → Google Calendar sync
lib.mjs          raw HTTP client + login + extraction helpers
.env             credentials (gitignored)
.cookies.json    session cache (gitignored, written after login)
package.json     deps: cheerio (HTML parsing), undici (per-host proxy dispatcher)
```
