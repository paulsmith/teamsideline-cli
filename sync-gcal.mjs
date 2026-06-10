#!/usr/bin/env node
// Sync TeamSideline team events into Google Calendar.
//
// Pulls events from every "active" team (season ending in current or future
// year), parses dates as America/Chicago, and upserts into the configured
// calendar using extendedProperties.private.tsHref as the dedup key.
//
// Title format: "[<prefix>] <kind>: <name>" if a prefix is set (e.g. for
// per-household-member tagging like initials), otherwise "<kind>: <name>".
//
// Usage:
//   node sync-gcal.mjs [--dry-run] [--prefix XX] [--calendar primary]
//                      [--window-days 60] [--verbose]
//
// Env: TS_GCAL_PREFIX provides the default --prefix value (empty if unset).

import { createHash } from 'node:crypto';
import { connectAndLogin, extractGrid, extractLinks, extractFormState, loadEnv } from './lib.mjs';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

// Load .env up-front so process.env values (e.g. TS_GCAL_PREFIX) are visible
// before flag defaults are evaluated.
loadEnv();

// Dedicated dispatcher for Google API calls. Node 22's built-in fetch reuses
// the proxy connection that was first opened for teamsideline.com, which the
// OneCLI gateway then treats as a TS-host request and refuses to inject
// Google OAuth into. A fresh ProxyAgent gives gcal requests their own CONNECT
// tunnel + credential lookup.
const gcalDispatcher = process.env.HTTPS_PROXY
  ? new ProxyAgent({ uri: process.env.HTTPS_PROXY })
  : null;
const gfetch = (url, init = {}) =>
  undiciFetch(url, gcalDispatcher ? { ...init, dispatcher: gcalDispatcher } : init);

const args = process.argv.slice(2);
const flags = {
  dryRun: false,
  verbose: false,
  prefix: process.env.TS_GCAL_PREFIX || '',
  calendar: 'primary',
  windowDays: 60,
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--dry-run') flags.dryRun = true;
  else if (a === '--verbose' || a === '-v') flags.verbose = true;
  else if (a === '--prefix') flags.prefix = args[++i];
  else if (a === '--calendar') flags.calendar = args[++i];
  else if (a === '--window-days') flags.windowDays = parseInt(args[++i], 10);
  else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
  else { console.error(`unknown arg: ${a}`); usage(); process.exit(1); }
}

function usage() {
  console.error(`Sync TS events into Google Calendar

Usage:
  sync-gcal.mjs [flags]

Flags:
  --dry-run            don't write to GCal; print what would happen
  --prefix XX          title prefix (default from TS_GCAL_PREFIX env, or none)
  --calendar primary   target calendar id (default primary)
  --window-days N      only sync events within N days from now (default 60)
  --verbose            log debug to stderr
`);
}

const log = (...a) => { if (flags.verbose) console.error('[sync]', ...a); };
const TZ = 'America/Chicago';
const CAL = 'https://www.googleapis.com/calendar/v3/calendars/' + encodeURIComponent(flags.calendar);

// A team's season label is current if its year suffix is current-year or later.
// e.g. "<team name> (Annual 2026)" → 2026 → active. "<team name> (Fall I 2025)" → stale.
function teamIsActive(name, now = new Date()) {
  const m = name.match(/\((?:[^)]*?)(\d{4})\)\s*$/);
  if (!m) return true; // unknown — keep
  return parseInt(m[1], 10) >= now.getFullYear();
}

// Parse "5/2/2026(Saturday) 10:00 AM" into { start: Date|null, isTBD }.
// Returns the local CT wall time as a Date constructed via toLocaleString trick:
// we build a string like "2026-05-02T10:00:00" and treat it as CT.
function parseEventDateTime(dateCell) {
  if (!dateCell) return { start: null, isTBD: true };
  const m = dateCell.match(/(\d{1,2})\/(\d{1,2})\/(\d{4}).*?(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return { start: null, isTBD: true };
  let [_, mo, d, y, h, mn, ap] = m;
  h = parseInt(h, 10);
  if (ap.toUpperCase() === 'PM' && h !== 12) h += 12;
  if (ap.toUpperCase() === 'AM' && h === 12) h = 0;
  const iso = `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}T${String(h).padStart(2,'0')}:${mn}:00`;
  return { startLocal: iso, isTBD: false };
}

// Default duration by kind (minutes). Most TS events don't surface a duration.
function defaultDuration(kind, name) {
  const n = (name || '').toLowerCase();
  if (kind === 'Game' || /game|tournament|classic/.test(n)) return 120;
  if (kind === 'Celebration') return 90;
  if (kind === 'Practice') return 90;
  return 90;
}

function addMinutes(iso, mins) {
  const [date, time] = iso.split('T');
  const [h, m, s] = time.split(':').map(Number);
  const total = h * 60 + m + mins;
  const dh = Math.floor(total / 60) % 24;
  const dm = total % 60;
  const dayDelta = Math.floor(total / (60 * 24));
  if (dayDelta === 0) {
    return `${date}T${String(dh).padStart(2,'0')}:${String(dm).padStart(2,'0')}:00`;
  }
  // Wrap to next day(s).
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + dayDelta);
  const ds = d.toISOString().slice(0, 10);
  return `${ds}T${String(dh).padStart(2,'0')}:${String(dm).padStart(2,'0')}:00`;
}

// Deterministic GCal event id from the TS event URL. The Calendar API accepts
// caller-supplied ids in base32hex (chars 0-9, a-v), 5-1024 long. Using the
// same id on each sync means re-creating a dedup-existing event returns 409,
// which we treat as "already there → patch instead of create" — sidestepping
// the eventual-consistency lag on privateExtendedProperty search.
function tsIdFor(href) {
  const hex = createHash('sha256').update(href || '').digest('hex').slice(0, 32);
  // hex (0-9a-f) is a valid subset of base32hex (0-9a-v). Prefix with 'ts' so
  // ids are easy to spot in event URLs.
  return 'ts' + hex;
}

// Build the event payload for GCal from a TS row + team context.
function buildEvent({ teamName, row, kindFromName }) {
  const { startLocal, isTBD } = parseEventDateTime(row.Date);
  const name = row['Event name'] || row['Event Name'] || row.Event || Object.values(row)[2] || 'Event';
  const kind = kindFromName(name);
  const homeVisitor = row['Home/Visitor'] || '';
  const results = row['Results'] || '';

  // Skip historic events with a real result (anything other than "To be played" / empty).
  if (results && !/^to be played$/i.test(results)) {
    return { skip: 'has result' };
  }
  const href = row['Event name_href'] || row.Date_href || '';
  const id = tsIdFor(href);
  const ext = { private: { tsHref: href, tsTeam: teamName, tsKind: kind || '' } };
  const base = {
    id,
    summary: titleFor({ kind, name, prefix: flags.prefix }),
    description: descriptionFor({ teamName, homeVisitor, row }),
    extendedProperties: ext,
  };
  if (isTBD || !startLocal) {
    const md = (row.Date || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!md) return { skip: 'no date' };
    const [_, mo, d, y] = md;
    const dateStr = `${y}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    return { event: { ...base, start: { date: dateStr }, end: { date: dateStr } } };
  }
  const endLocal = addMinutes(startLocal, defaultDuration(kind, name));
  return {
    event: {
      ...base,
      start: { dateTime: startLocal, timeZone: TZ },
      end:   { dateTime: endLocal,   timeZone: TZ },
    },
  };
}

function titleFor({ kind, name, prefix }) {
  // Skip the kind prefix when it would just repeat the name — TS often labels
  // a practice row simply "Practice", giving "Practice: Practice".
  const k = kind && kind.toLowerCase() !== (name || '').toLowerCase() ? `${kind}: ` : '';
  const p = prefix ? `[${prefix}] ` : '';
  return `${p}${k}${name}`.trim();
}

function descriptionFor({ teamName, homeVisitor, row }) {
  const lines = [`Team: ${teamName}`];
  if (homeVisitor) lines.push(`Home/Visitor: ${homeVisitor}`);
  if (row['Event name_notes']) lines.push(`Notes: ${row['Event name_notes']}`);
  if (row['Event name_href']) lines.push(`TS: ${row['Event name_href']}`);
  return lines.join('\n');
}

// Infer kind from event name keywords. Practice/Game/Tournament are the
// common patterns on TS.
function kindFromName(name) {
  const n = (name || '').toLowerCase();
  if (/\bpractice\b/.test(n)) return 'Practice';
  if (/\btournament|classic|memorial\b/.test(n)) return 'Tournament';
  if (/^vs\b|\bgame\b|home\s*game|away\s*game/.test(n)) return 'Game';
  if (/celebration|party|party|banquet/.test(n)) return 'Celebration';
  return 'Game';
}

// GCal API helpers. We use deterministic ids (tsIdFor), so the upsert flow
// is GET-by-id → if missing, POST with id; if present and differs, PATCH.
async function getById(id) {
  const r = await gfetch(`${CAL}/events/${encodeURIComponent(id)}`);
  if (r.status === 404) return null;
  if (r.status === 410) return { _gone: true };  // soft-deleted
  if (!r.ok) throw new Error(`get ${r.status}: ${await r.text()}`);
  return r.json();
}

async function createEvent(ev) {
  const r = await gfetch(`${CAL}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ev),
  });
  if (!r.ok) throw new Error(`create ${r.status}: ${await r.text()}`);
  return r.json();
}

async function patchEvent(id, ev) {
  const r = await gfetch(`${CAL}/events/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ev),
  });
  if (!r.ok) throw new Error(`patch ${r.status}: ${await r.text()}`);
  return r.json();
}

// Strip timezone offset / Z suffix so we compare the local wall time only.
// Google echoes back start.dateTime with the resolved offset ("2026-06-07T09:00:00-05:00")
// while we send the bare local time ("2026-06-07T09:00:00") plus a timeZone field.
function wallTime(point) {
  const v = point?.dateTime || point?.date || '';
  return v.replace(/([+-]\d{2}:\d{2}|Z)$/, '');
}

function eventDiffers(existing, proposed) {
  const e = existing, p = proposed;
  if ((e.summary || '') !== (p.summary || '')) return true;
  if ((e.description || '') !== (p.description || '')) return true;
  if (wallTime(e.start) !== wallTime(p.start)) return true;
  if (wallTime(e.end) !== wallTime(p.end)) return true;
  return false;
}

async function syncOne({ teamName, row }) {
  const built = buildEvent({ teamName, row, kindFromName });
  if (built.skip) return { action: 'skip', reason: built.skip };
  const tsHref = built.event.extendedProperties.private.tsHref;
  if (!tsHref) return { action: 'skip', reason: 'no tsHref (no event-detail link)' };

  // Optional cutoff: skip events more than windowDays out.
  const startStr = built.event.start.dateTime || built.event.start.date;
  const startMs = Date.parse(startStr.length === 10 ? `${startStr}T12:00:00${tzOffset()}` : startStr + (startStr.endsWith('Z') ? '' : tzOffset()));
  const now = Date.now();
  if (Number.isFinite(startMs)) {
    if (startMs < now - 24 * 3600 * 1000) return { action: 'skip', reason: 'past' };
    if (startMs > now + flags.windowDays * 24 * 3600 * 1000) return { action: 'skip', reason: 'beyond window' };
  }

  if (flags.dryRun) {
    log('would upsert', built.event.summary, startStr, '→', tsHref);
    return { action: 'dry', event: built.event };
  }
  const id = built.event.id;
  const existing = await getById(id);
  if (existing && !existing._gone) {
    if (eventDiffers(existing, built.event)) {
      await patchEvent(id, built.event);
      return { action: 'update', id, summary: built.event.summary };
    }
    return { action: 'noop', id };
  }
  // If soft-deleted (410), POST with same id is refused — generate a new id.
  if (existing?._gone) {
    delete built.event.id;
  }
  const created = await createEvent(built.event);
  return { action: 'create', id: created.id, summary: built.event.summary };
}

// Compute current CT offset (-06:00 / -05:00) as a coarse hint for date-only events.
function tzOffset() {
  // Get current offset for America/Chicago.
  const now = new Date();
  const local = new Date(now.toLocaleString('en-US', { timeZone: TZ }));
  const utc = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' }));
  const offsetMin = Math.round((local - utc) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const h = String(Math.floor(Math.abs(offsetMin) / 60)).padStart(2, '0');
  const m = String(Math.abs(offsetMin) % 60).padStart(2, '0');
  return `${sign}${h}:${m}`;
}

// Walk every page of a team's `/Team/Events/Events.aspx` grid via Telerik
// __doPostBack — this is the only TS view that includes practices alongside
// games and tournaments. Page-number postback targets are visible in the
// pager (e.g. ctl05 = page 1, ctl07 = page 2). We accumulate rows across
// all pages; the response __VIEWSTATE from page N seeds the page N+1 POST.
async function fetchAllTeamEvents(s, eventsUrl) {
  const first = await s.get(eventsUrl);
  const rows = [];
  rows.push(...(extractGrid(first.$, 'ctl00_ContentUnit_EventsGrid_ctl00') || []));

  // Parse pager: each page-number anchor has href like
  //   javascript:__doPostBack('ctl00$ContentUnit$EventsGrid$ctl00$ctl03$ctl01$ctl07','')
  // and link text equal to the page number ("2", "3", ...). Walk pages 2..N
  // in order, using the prior response's hidden state for each POST.
  const pageTargets = [];
  first.$('a[href^="javascript:__doPostBack"]').each((_, a) => {
    const href = first.$(a).attr('href') || '';
    const text = first.$(a).text().trim();
    const m = href.match(/__doPostBack\('([^']+)','([^']*)'\)/);
    if (!m) return;
    if (!/^EventsGrid\$ctl00\$ctl03\$ctl01\$ctl\d+$/.test(m[1].replace(/^ctl00\$ContentUnit\$/, ''))) return;
    if (!/^\d+$/.test(text)) return;  // skip prev/next icon buttons
    const pageNum = parseInt(text, 10);
    if (pageNum < 2) return;  // page 1 already loaded
    pageTargets.push({ pageNum, target: m[1] });
  });
  pageTargets.sort((a, b) => a.pageNum - b.pageNum);

  let currentHtml = first.html;
  for (const { target } of pageTargets) {
    const fields = extractFormState(currentHtml);
    fields['__EVENTTARGET'] = target;
    fields['__EVENTARGUMENT'] = '';
    const res = await s.post(eventsUrl, fields);
    rows.push(...(extractGrid(res.$, 'ctl00_ContentUnit_EventsGrid_ctl00') || []));
    currentHtml = res.html;
  }

  // Filter out the pager noise row (date cell contains "Page size") and any
  // empty/select-only rows produced by the RadGrid footer.
  return rows.filter(r => {
    const d = r.Date || '';
    const n = r['Event Name'] || r['Event name'] || '';
    if (!d || d.includes('Page size')) return false;
    if (!n || n === 'select' || n.length < 2) return false;
    return true;
  });
}

// Normalize an Events.aspx row to the same shape as the Team.aspx EventsGrid
// rows, so buildEvent() and the rest of the sync don't care which source it
// came from. Events.aspx uses "Event Name" with capital N; Team.aspx uses
// "Event name" (lowercase). We canonicalize on lowercase here.
function normalizeRow(row) {
  const out = { ...row };
  if (row['Event Name'] !== undefined && row['Event name'] === undefined) {
    out['Event name'] = row['Event Name'];
    if (row['Event Name_href']) out['Event name_href'] = row['Event Name_href'];
    if (row['Event Name_notes']) out['Event name_notes'] = row['Event Name_notes'];
  }
  return out;
}

async function main() {
  const s = await connectAndLogin({ verbose: flags.verbose });
  // Pull team list, filter to active.
  const { $ } = await s.get('/Team/Teams.aspx');
  const raw = extractLinks($, 'a[href*="Team.aspx?d="]');
  const seen = new Set();
  const teams = [];
  for (const t of raw) {
    if (!t.text || seen.has(t.text)) continue;
    seen.add(t.text);
    teams.push({ name: t.text, href: t.href });
  }
  const active = teams.filter(t => teamIsActive(t.name));
  log(`teams: ${teams.length} total, ${active.length} active`);

  const summary = { create: 0, update: 0, noop: 0, skip: 0, error: 0, errors: [] };
  for (const team of active) {
    log('team', team.name);
    let teamPage;
    try {
      teamPage = await s.get(team.href);
    } catch (e) {
      log('team page failed:', e.message);
      summary.error++;
      summary.errors.push({ team: team.name, err: e.message });
      continue;
    }
    // Find the team-scoped Events.aspx URL — it's a nav link on every team
    // page. This grid includes practices, which the Team.aspx EventsGrid does
    // not. Fall back to the Team.aspx grid if the link can't be found.
    const eventsLink = teamPage.$('a[href*="/Team/Events/Events.aspx"]').first().attr('href');
    let events;
    if (eventsLink) {
      try {
        events = await fetchAllTeamEvents(s, eventsLink);
      } catch (e) {
        log('  events page failed, falling back to team grid:', e.message);
        events = extractGrid(teamPage.$, 'ctl00_ContentUnit_EventsGrid_ctl00') || [];
      }
    } else {
      events = extractGrid(teamPage.$, 'ctl00_ContentUnit_EventsGrid_ctl00') || [];
    }
    log(`  ${events.length} events`);
    for (const raw of events) {
      const row = normalizeRow(raw);
      try {
        const r = await syncOne({ teamName: team.name, row });
        summary[r.action] = (summary[r.action] || 0) + 1;
        if (flags.verbose) log(' ', r.action, r.summary || r.reason || '');
      } catch (e) {
        summary.error++;
        summary.errors.push({ team: team.name, name: row['Event name'], err: e.message });
        log('  error', e.message);
      }
    }
  }
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(e => {
  console.error('fatal:', e.message);
  if (flags.verbose) console.error(e.stack);
  process.exit(1);
});
