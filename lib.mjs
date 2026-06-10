// Raw-HTTP TeamSideline client.
//
// TS is ASP.NET WebForms + Telerik RadControls — no REST API. We harvest
// __VIEWSTATE / __EVENTVALIDATION from the SignIn page, POST credentials
// with proper Telerik _ClientState payloads, persist the session cookies,
// and parse subsequent pages with cheerio.

import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import * as cheerio from 'cheerio';

const HERE = dirname(fileURLToPath(import.meta.url));
const COOKIE_PATH = resolve(HERE, '.cookies.json');
const BASE = 'https://teamsideline.com';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

export function loadEnv(path = '.env') {
  try {
    for (const line of readFileSync(resolve(HERE, path), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m) process.env[m[1]] ??= m[2];
    }
  } catch {}
}

// Minimal cookie jar — TS only sets ASP.NET_SessionId and Cit-SportsIdentity.
class CookieJar {
  constructor(initial = {}) { this.cookies = { ...initial }; }
  ingest(setCookieHeaders) {
    for (const h of setCookieHeaders) {
      const [pair] = h.split(';');
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) this.cookies[name] = value;
    }
  }
  header() {
    return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }
  toJSON() { return this.cookies; }
  static fromJSON(obj) { return new CookieJar(obj || {}); }
}

function saveJar(jar) {
  try { writeFileSync(COOKIE_PATH, JSON.stringify(jar.toJSON(), null, 2)); } catch {}
}
function loadJar() {
  try { return CookieJar.fromJSON(JSON.parse(readFileSync(COOKIE_PATH, 'utf8'))); }
  catch { return null; }
}
function clearJar() { try { unlinkSync(COOKIE_PATH); } catch {} }

// fetch wrapper that threads cookies and follows redirects manually so we
// can capture every Set-Cookie along the way.
async function httpFetch(url, { method = 'GET', body, jar, referer, verbose } = {}) {
  let current = url;
  const maxRedirects = 8;
  for (let i = 0; i < maxRedirects; i++) {
    const headers = {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    };
    if (jar) headers['Cookie'] = jar.header();
    if (referer) headers['Referer'] = referer;
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (verbose) console.error('[ts] http', method, current);
    const r = await fetch(current, { method, headers, body, redirect: 'manual' });
    if (jar) {
      const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
      if (setCookies.length) jar.ingest(setCookies);
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      // Force HTTPS — TS sometimes redirects to http://, browsers upgrade.
      let next = new URL(r.headers.get('location'), current).toString();
      if (next.startsWith('http://teamsideline.com')) next = next.replace('http://', 'https://');
      current = next;
      method = 'GET';
      body = undefined;
      continue;
    }
    const text = await r.text();
    return { status: r.status, text, finalUrl: current };
  }
  throw new Error('too many redirects');
}

function parseAspNetTokens(html) {
  const grab = (id) => {
    const m = html.match(new RegExp(`<input[^>]+id="${id}"[^>]+value="([^"]*)"`));
    return m ? m[1] : '';
  };
  return {
    viewState: grab('__VIEWSTATE'),
    viewStateGen: grab('__VIEWSTATEGENERATOR'),
    eventValidation: grab('__EVENTVALIDATION'),
  };
}

async function freshLogin(jar, user, pass, { verbose } = {}) {
  const get = await httpFetch(`${BASE}/Team/SignIn.aspx`, { jar, verbose });
  const { viewState, viewStateGen, eventValidation } = parseAspNetTokens(get.text);
  if (!viewState) throw new Error('SignIn page missing __VIEWSTATE');

  // Telerik RadInput requires the actual value in the visible field AND
  // a JSON _ClientState blob mirroring it.
  const cs = (v) => JSON.stringify({
    enabled: true,
    emptyMessage: '',
    validationText: v,
    valueAsString: v,
    lastSetTextBoxValue: v,
  });
  const form = new URLSearchParams();
  form.set('PageStyleSheetManager_TSSM', '');
  form.set('PageScriptManager_TSM', '');
  form.set('__EVENTTARGET', 'ctl00$ContentUnit$OkButton');
  form.set('__EVENTARGUMENT', '');
  form.set('__VIEWSTATE', viewState);
  form.set('__VIEWSTATEGENERATOR', viewStateGen);
  form.set('__EVENTVALIDATION', eventValidation);
  form.set('ctl00_MessageWindow_ClientState', '');
  form.set('ctl00_PageWindowManager_ClientState', '');
  form.set('ctl00$ContentUnit$EmailTextBox', user);
  form.set('ctl00_ContentUnit_EmailTextBox_ClientState', cs(user));
  form.set('ctl00$ContentUnit$PasswordTextBox', pass);
  form.set('ctl00_ContentUnit_PasswordTextBox_ClientState', cs(pass));
  form.set('ctl00_ContentUnit_OkButton_ClientState', '');
  form.set('ctl00_ContentUnit_CreateAccountButton_ClientState', '');

  const post = await httpFetch(`${BASE}/Team/SignIn.aspx`, {
    method: 'POST',
    body: form.toString(),
    jar,
    referer: `${BASE}/Team/SignIn.aspx`,
    verbose,
  });
  if (!jar.cookies['Cit-SportsIdentity']) {
    const errMatch = post.text.match(/alert alert-danger[^>]*>\s*([^<]+)/);
    throw new Error('login failed' + (errMatch ? `: ${errMatch[1].trim()}` : ''));
  }
}

// TS session — holds the cookie jar and exposes get(path) for parsed pages.
export class Session {
  constructor({ verbose = false } = {}) {
    this.verbose = verbose;
    this.jar = null;
  }

  async ensureAuth() {
    loadEnv();
    // Try cached cookies first.
    const cached = loadJar();
    if (cached?.cookies?.['Cit-SportsIdentity']) {
      this.jar = cached;
      const probe = await httpFetch(`${BASE}/Team/Home.aspx`, { jar: this.jar, verbose: this.verbose });
      if (probe.status === 200 && !probe.finalUrl.includes('SignIn.aspx')) return;
      if (this.verbose) console.error('[ts] cached cookies stale, re-login');
      clearJar();
    }
    this.jar = new CookieJar();
    const user = process.env.TS_USERNAME;
    const pass = process.env.TS_PASSWORD;
    if (!user || !pass) throw new Error('TS_USERNAME / TS_PASSWORD missing from .env');
    await freshLogin(this.jar, user, pass, { verbose: this.verbose });
    saveJar(this.jar);
  }

  async get(path) {
    const url = path.startsWith('http') ? path : `${BASE}${path.startsWith('/') ? '' : '/'}${path}`;
    const r = await httpFetch(url, { jar: this.jar, verbose: this.verbose });
    if (r.status !== 200) throw new Error(`GET ${url} -> ${r.status}`);
    if (r.finalUrl.includes('SignIn.aspx')) throw new Error(`auth lost on ${url}`);
    return { $: cheerio.load(r.text), html: r.text, url: r.finalUrl };
  }

  // POST a form back to the given page. `fields` is a plain object of name→value
  // pairs; the caller is responsible for including hidden ASP.NET tokens
  // (__VIEWSTATE, __EVENTVALIDATION, __VIEWSTATEGENERATOR) preserved from the
  // last GET / POST response — use extractFormState() to capture them.
  async post(path, fields) {
    const url = path.startsWith('http') ? path : `${BASE}${path.startsWith('/') ? '' : '/'}${path}`;
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    const r = await httpFetch(url, {
      method: 'POST',
      body: form.toString(),
      jar: this.jar,
      referer: url,
      verbose: this.verbose,
    });
    if (r.status !== 200) throw new Error(`POST ${url} -> ${r.status}`);
    if (r.finalUrl.includes('SignIn.aspx')) throw new Error(`auth lost on ${url}`);
    return { $: cheerio.load(r.text), html: r.text, url: r.finalUrl };
  }

  close() {}
}

// Extract the hidden ASP.NET form fields (__VIEWSTATE etc) needed to round-trip
// a postback. Pair with Session.post() — the response's __VIEWSTATE replaces
// the prior one, so capture it again after each postback.
export function extractFormState(html) {
  const fields = {};
  const re = /<input[^>]+type="hidden"[^>]+name="([^"]+)"[^>]+value="([^"]*)"/g;
  let m;
  while ((m = re.exec(html))) fields[m[1]] = m[2];
  // Tolerate the (name, type, value) attribute ordering Telerik sometimes uses.
  const re2 = /<input[^>]+name="([^"]+)"[^>]+type="hidden"[^>]+value="([^"]*)"/g;
  while ((m = re2.exec(html))) if (!(m[1] in fields)) fields[m[1]] = m[2];
  return fields;
}

export async function connectAndLogin({ verbose = false } = {}) {
  const s = new Session({ verbose });
  await s.ensureAuth();
  return s;
}

// Get a normalized text from a cheerio element — collapse whitespace and
// strip the Telerik a11y noise that shows up in inner text.
function ntext($el) {
  return ($el.text() || '')
    .replace(/\r/g, '')
    .replace(/ /g, ' ')
    .replace(/Header Cell/g, '')
    .replace(/Poll Status/g, '')
    .replace(/Directions/g, '')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean)
    .join('\n');
}

// Absolute URL helper for hrefs (TS pages mix absolute + relative).
function abs(href) {
  if (!href) return null;
  if (href.startsWith('http')) return href;
  return new URL(href, BASE).toString();
}

// Extract a Telerik RadGrid by id (e.g. ctl00_ContentUnit_EventsGrid_ctl00).
export function extractGrid($, tableId) {
  const t = $(`#${tableId}`);
  if (!t.length) return null;
  const headers = t.find('thead th, thead td').map((_, h) => $(h).text().trim()).get();
  const rows = [];
  t.find('tbody tr').each((_, tr) => {
    const cells = $(tr).find('td');
    const row = {};
    cells.each((i, td) => {
      const $td = $(td);
      const key = headers[i] || `col${i}`;
      const link = $td.find('a[href]').first();
      // Events grid puts the canonical event name in the <a> and bleeds
      // StaffNotesLabel into the same cell — split them so callers can
      // use the anchor text without the notes blob.
      const notesEl = $td.find('[id*="NotesLabel"]').first();
      if (link.length && notesEl.length) {
        row[key] = ntext(link).replace(/\n+/g, ' ');
        const notesText = ntext(notesEl).replace(/\n+/g, ' ');
        if (notesText) row[`${key}_notes`] = notesText;
      } else {
        row[key] = ntext($td).replace(/\n+/g, ' ');
      }
      if (link.length) row[`${key}_href`] = abs(link.attr('href'));
    });
    rows.push(row);
  });
  return rows;
}

// Extract a Telerik RadScheduler agenda view (Home.aspx). Each event is a
// <table class="rsAgendaTable">; the date header is the previous DOM sibling.
export function extractAgenda($) {
  const tables = $('table.rsAgendaTable');
  const out = [];
  tables.each((_, table) => {
    const $t = $(table);
    const dateHeader = ntext($t.prev());
    const lines = ntext($t).split('\n').filter(Boolean);
    const time = lines[0] || '';
    const summary = lines[1] || '';
    const m = summary.match(/^(Game|Practice|Event|Celebration|Tournament):\s*(.*)$/);
    const meet = lines.slice(2).join(' | ');
    const link = $t.find('a[href*="EventView.aspx"]').first();
    out.push({
      date: dateHeader,
      time,
      kind: m ? m[1] : null,
      summary: m ? m[2].trim() : summary,
      meetInfo: meet,
      href: link.length ? abs(link.attr('href')) : null,
    });
  });
  return out;
}

// Extract a Telerik RadScheduler week/month view — events live in div.rsApt
// (and have nested copies inside .rsAptOut/.rsAptMid/.rsAptIn). Top-level only.
export function extractCalendarEvents($) {
  const all = $('div.rsApt');
  const tops = all.filter((_, el) => $(el).parents('div.rsApt').length === 0);
  const out = [];
  tops.each((_, el) => {
    const $el = $(el);
    const lines = ntext($el).split('\n').filter(Boolean);
    const header = lines[0] || '';
    const m = header.match(/^(Game|Practice|Event|Celebration|Tournament):\s*([0-9: APM-]+)\s*(.*)$/);
    const link = $el.find('a[href*="EventView.aspx"]').first();
    out.push({
      kind: m ? m[1] : null,
      time: m ? m[2].trim() : null,
      summary: m ? m[3].trim() : header,
      meetInfo: lines.slice(1).join(' | '),
      href: link.length ? abs(link.attr('href')) : null,
    });
  });
  return out;
}

export function extractCalendarRange($) {
  const cmd = ntext($('.rsHeader'));
  const m = cmd.match(/\d{1,2}\/\d{1,2}\/\d{4}\s*-\s*\d{1,2}\/\d{1,2}\/\d{4}/)
        || cmd.match(/[A-Z][a-z]+ \d{4}/);
  return m ? m[0] : '';
}

// All anchors matching a selector with text + href.
export function extractLinks($, selector) {
  const out = [];
  $(selector).each((_, a) => {
    const $a = $(a);
    const text = ntext($a).replace(/\n+/g, ' ');
    const href = abs($a.attr('href'));
    if (text || href) out.push({ text, href, id: $a.attr('id') || null });
  });
  return out;
}

// Identify the messages grid on Communications pages (received/sent). Returns
// the most-populated grid table id and its header list.
export function findMessagesGrid($) {
  const tables = $('table[id*="Grid"]').toArray();
  let best = null;
  for (const t of tables) {
    const $t = $(t);
    const id = $t.attr('id');
    const headers = $t.find('thead th').map((_, h) => $(h).text().trim()).get();
    const rowCount = $t.find('tbody tr').length;
    if (!best || rowCount > best.rowCount) best = { id, headers, rowCount };
  }
  return best;
}

export function printTable(rows, columns) {
  if (!rows || rows.length === 0) {
    console.log('(no rows)');
    return;
  }
  const cols = columns || Object.keys(rows[0]).filter(k => !k.endsWith('_href'));
  const widths = cols.map(c => Math.max(c.length, ...rows.map(r => String(r[c] ?? '').split('\n')[0].length)));
  const fmt = (vals) => vals.map((v, i) => String(v ?? '').padEnd(widths[i])).join('  ');
  console.log(fmt(cols));
  console.log(widths.map(w => '-'.repeat(w)).join('  '));
  for (const r of rows) {
    const vals = cols.map(c => String(r[c] ?? '').split('\n')[0]);
    console.log(fmt(vals));
  }
}
