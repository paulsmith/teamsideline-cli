#!/usr/bin/env node
// Team Sideline read-only CLI.
//
// Usage:
//   ts teams                  list your teams
//   ts team <name|index>      show team detail (events, roster, staff)
//   ts roster <name|index>    show just the roster
//   ts calendar               show your calendar
//   ts comms                  show received communications
//   ts comms sent             show sent communications
//   ts home                   show home page summary
//
// Flags: --json, --verbose
// Env: TS_USERNAME, TS_PASSWORD — load from .env if present.

import {
  connectAndLogin,
  extractGrid,
  extractLinks,
  extractAgenda,
  extractCalendarEvents,
  extractCalendarRange,
  findMessagesGrid,
  printTable,
} from './lib.mjs';

const args = process.argv.slice(2);
const flags = { json: false, verbose: false };
const positional = [];
for (const a of args) {
  if (a === '--json') flags.json = true;
  else if (a === '--verbose' || a === '-v') flags.verbose = true;
  else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
  else positional.push(a);
}
const [cmd, ...rest] = positional;
if (!cmd) { usage(); process.exit(1); }

function usage() {
  console.error(`Team Sideline read-only CLI

Usage:
  ts teams                  list your teams (across seasons)
  ts team <name|index>      show team detail
  ts roster <name|index>    show just the roster
  ts calendar               show your calendar
  ts comms [sent]           show received (default) or sent communications
  ts home                   show home page activity summary

Flags:
  --json       JSON output
  --verbose    log debug info to stderr
  --help       this message
`);
}

const out = (obj) => {
  if (flags.json) console.log(JSON.stringify(obj, null, 2));
};

function pickTeam(teams, query) {
  if (!query) return null;
  if (/^\d+$/.test(query)) return teams[parseInt(query, 10)] || null;
  const q = query.toLowerCase();
  return teams.find(t => t.name.toLowerCase().includes(q)) || null;
}

async function listTeams(s) {
  const { $ } = await s.get('/Team/Teams.aspx');
  const raw = extractLinks($, 'a[href*="Team.aspx?d="]');
  // Dedupe by display name — same team can appear under multiple `d=` views.
  const seen = new Set();
  const teams = [];
  for (const t of raw) {
    if (!t.text || seen.has(t.text)) continue;
    seen.add(t.text);
    teams.push({ name: t.text, href: t.href });
  }
  return teams;
}

async function cmdTeams(s) {
  const teams = await listTeams(s);
  if (flags.json) return out(teams);
  console.log(`${teams.length} team(s):\n`);
  teams.forEach((t, i) => console.log(`  [${i}] ${t.name}`));
}

async function cmdTeam(s, query) {
  const teams = await listTeams(s);
  const team = pickTeam(teams, query);
  if (!team) {
    console.error(`team not found: ${query}\nteams: ${teams.map(t => t.name).join(', ')}`);
    process.exit(2);
  }
  const { $ } = await s.get(team.href);
  const announcements = extractGrid($, 'ctl00_ContentUnit_AnnouncementGrid_ctl00');
  const events = extractGrid($, 'ctl00_ContentUnit_EventsGrid_ctl00');
  const players = extractGrid($, 'ctl00_ContentUnit_PlayerGrid_ctl00');
  const staff = extractGrid($, 'ctl00_ContentUnit_StaffGrid_ctl00');
  const data = { team: team.name, href: team.href, announcements, events, players, staff };
  if (flags.json) return out(data);

  console.log(`# ${team.name}\n`);

  if (announcements && announcements.length) {
    console.log('## Announcements');
    for (const a of announcements) console.log('  - ' + (a.Announcements || Object.values(a)[0] || '').replace(/\n+/g, ' / '));
    console.log();
  }
  if (events && events.length) {
    console.log('## Events');
    printTable(events, ['Date', 'Time', 'Event name', 'Home/Visitor', 'Results']);
    console.log();
  }
  if (players && players.length) {
    console.log('## Roster');
    printTable(players, Object.keys(players[0]).filter(k => !k.endsWith('_href')));
    console.log();
  }
  if (staff && staff.length) {
    console.log('## Staff');
    for (const sm of staff) console.log('  - ' + Object.values(sm).filter(Boolean).join(' — ').replace(/\n+/g, ' / '));
    console.log();
  }
}

async function cmdRoster(s, query) {
  const teams = await listTeams(s);
  const team = pickTeam(teams, query);
  if (!team) { console.error(`team not found: ${query}`); process.exit(2); }
  const { $ } = await s.get(team.href);
  const players = extractGrid($, 'ctl00_ContentUnit_PlayerGrid_ctl00');
  if (flags.json) return out({ team: team.name, players });
  console.log(`# ${team.name} — roster\n`);
  printTable(players, Object.keys(players[0] || {}).filter(k => !k.endsWith('_href')));
}

async function cmdCalendar(s) {
  const { $ } = await s.get('/Team/Calendar.aspx');
  const events = extractCalendarEvents($);
  const dateRange = extractCalendarRange($);
  if (flags.json) return out({ dateRange, events });
  console.log(`# Calendar — ${dateRange || 'current view'}\n`);
  if (events.length === 0) {
    console.log('(no events visible in this view)');
    return;
  }
  for (const e of events) {
    const k = e.kind ? `[${e.kind}]` : '';
    const t = e.time ? ` ${e.time}` : '';
    console.log(`  ${k}${t} ${e.summary}`);
    if (e.meetInfo) console.log(`      ${e.meetInfo}`);
  }
}

async function cmdComms(s, kind) {
  const path = kind === 'sent'
    ? '/Team/Communication/Log.aspx'
    : '/Team/Communication/Received.aspx';
  const { $ } = await s.get(path);
  const target = findMessagesGrid($);
  if (!target || target.rowCount === 0) {
    if (flags.json) return out([]);
    console.log('(no messages)');
    return;
  }
  const rows = extractGrid($, target.id);
  if (flags.json) return out({ kind: kind || 'received', headers: target.headers, rows });
  console.log(`# Communications (${kind || 'received'}) — ${rows.length}\n`);
  printTable(rows, target.headers);
}

async function cmdHome(s) {
  const { $ } = await s.get('/Team/Home.aspx');
  const events = extractAgenda($);
  if (flags.json) return out({ events });
  if (!events || events.length === 0) {
    console.log('(no upcoming events visible on Home page)');
    return;
  }
  console.log(`# Home — upcoming (${events.length})\n`);
  let lastDate = '';
  for (const e of events) {
    if (e.date && e.date !== lastDate) {
      console.log(`\n## ${e.date}`);
      lastDate = e.date;
    }
    const k = e.kind ? `[${e.kind}]` : '';
    console.log(`  ${e.time}  ${k} ${e.summary}`);
    if (e.meetInfo) console.log(`      ${e.meetInfo}`);
  }
}

let s;
try {
  s = await connectAndLogin({ verbose: flags.verbose });
  switch (cmd) {
    case 'teams':    await cmdTeams(s); break;
    case 'team':     await cmdTeam(s, rest[0]); break;
    case 'roster':   await cmdRoster(s, rest[0]); break;
    case 'calendar': await cmdCalendar(s); break;
    case 'comms':    await cmdComms(s, rest[0]); break;
    case 'home':     await cmdHome(s); break;
    default:
      console.error(`unknown command: ${cmd}`);
      usage();
      process.exit(1);
  }
} catch (e) {
  console.error('error:', e.message);
  if (flags.verbose) console.error(e.stack);
  process.exit(1);
} finally {
  if (s) s.close();
}
