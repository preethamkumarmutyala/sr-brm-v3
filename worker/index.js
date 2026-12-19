// SR BRM API - Cloudflare Worker
//   GET /calendar       your club's rides from the Audax calendars (2025, 2026, 2027), with the event id when the ride has a page
//   GET /ev/:id         one event page: details, ride name, riders, route-map link, route-card ids
//   GET /rt/:id         official route card (View route): controls + cue sheet
//   GET /event/:dist and /route/:dist   old addresses for this week's 200/300/400/600 (kept so nothing breaks)
//   GET /crossings/:id   control times recorded by the team (public, read only)
//   /team/...            account sign-in, user administration, control times and live positions
//   /track               receives locations from the Traccar Client app (only kept for registered riders during their ride)
// Team features need a D1 database, Gmail app-password secret and configured first-admin email.

import { connect } from "cloudflare:sockets";

const SOURCE = "https://www.audaxindia.in";
const CLUB = "Secunderabad Randonneurs";
const CALENDAR_HOME = `${SOURCE}/events.php`;   // Audax's current-year calendar; it also links to the other years
const YEARS_BACK = 1;                          // past seasons to include before the current one (1 = last year; raise it to go further back)
const YEARS_AHEAD = 1;                         // upcoming rides: this many years after the current one
const LEGACY = { "600": "10047", "200": "10048", "300": "10049", "400": "10050" };
const TEST_RIDE_ID = "999999";
const TEST_AIR = "0949";
// Keep this staging-only test event fixed so it expires once, instead of moving to "now" on every request.
const TEST_RIDE_DATE = "2026-11-03";
const TEST_RIDE_START = "06:55";

function virtualTestEvent() {
  const date = TEST_RIDE_DATE, [year, month, day] = date.split("-");
  const monthName = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(month) - 1];
  return {
    id: TEST_RIDE_ID, year: Number(year), month: Number(month), day: Number(day), date,
    distance: "24.64", title: `Staging home–college–home GPS test on ${Number(day)}-${monthName}-${year}`,
    rideName: "Preetham's staging home–college–home test", registrationClose: "", startTime: TEST_RIDE_START,
    startLocation: "Private staging test start", routeMap: "", calendarId: TEST_RIDE_ID, routeId: "",
    riderCount: 1, riders: [{ seq: "1", name: "Preetham Kumar", air: TEST_AIR, fee: "", medal: "", result: "", club: "Staging" }],
    fetchedAt: new Date().toISOString()
  };
}

function virtualTestRoute() {
  const controls = [
    { no: 1, km: "0.00", location: "Private staging test start", type: "START POINT", open: "", close: "" },
    { no: 2, km: "12.12", location: "College of Fine Arts, JNAFA University (turnaround)", type: "CONTROL", open: "", close: "" },
    { no: 3, km: "24.64", location: "Private staging test finish", type: "END POINT", open: "", close: "" }
  ];
  return { id: TEST_RIDE_ID, info: { routeName: "Staging home–college–home", distance: "24.64" }, controls,
    cue: controls.map((c, i) => ({ no: i + 1, control: true, location: c.location, type: c.type,
      partial: i === 0 ? "0.00" : i === 1 ? "12.12" : "12.52", km: c.km, open: "", close: "" })),
    fetchedAt: new Date().toISOString() };
}

const CACHE_TTL = 300;          // event + riders: 5 minutes (older events: 6 hours)
const ROUTE_TTL = 1800;         // route card: 30 minutes
const CALENDAR_TTL = 1800;      // calendar: 30 minutes
const FETCH_TIMEOUT_MS = 8000;
const UA = "SR-BRM-Portal/4.0 (+https://sr-brm-v3.pages.dev)";
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

// ---- parse start ----
function clean(text) {
  return String(text)
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/\s+/g, " ")
    .trim();
}

// Reads the page Audax shows for "View route" (route-card.php)
function parseRouteCard(html) {
  const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "");
  const flat = clean(body);
  const pick = re => ((flat.match(re) || [])[1] || "").trim();
  const info = {
    routeName: pick(/Route Name:\s*(.*?)\s+Homologation/i),
    distance: pick(/Distance:\s*([\d.]+)\s*Km/i),
    brevet: pick(/Distance:\s*[\d.]+\s*Km\s*\(\s*(\d+)\s*Km\s*\)/i),
    date: pick(/Date:\s*(\d{1,2}-[A-Za-z]{3}-\d{4})/i),
    startingHour: pick(/Starting Hour:\s*(\d{1,2}:\d{2})/i),
    map: pick(/(https?:\/\/ridewithgps\.com\/routes\/\d+)/i)
  };

  // Every numbered row of the big table. The first columns are read from the left and the two formatted time columns
  // from the right, because the page also carries two extra (hidden) plain-time columns between TOTAL and the formatted ones:
  // # | C | LOCATION | REF No. (type) | Co.Ord. (manual/auto) | ROAD NUMBER | PARTIAL KM | TOTAL | [open | close] | OPEN | CLOSE
  const cue = [];
  for (const m of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cols = [...m[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(x => clean(x[1]));
    const n = cols.length;
    if (n < 10 || !/^\d+$/.test(cols[0])) continue;
    cue.push({
      no: Number(cols[0]),
      control: cols[1].toUpperCase() === "C",
      location: cols[2],
      type: cols[3],
      coord: cols[4],
      partial: cols[6],
      km: cols[7],
      open: cols[n - 2],
      close: cols[n - 1]
    });
  }

  const marked = cue.filter(r => r.control);
  const controls = marked.map((r, i) => ({
    no: r.no,
    km: r.km,
    location: r.location,
    type: [r.type || (i === 0 ? "START POINT" : i === marked.length - 1 ? "END POINT" : ""), r.coord && `(${r.coord})`]
      .filter(Boolean).join(" "),
    open: r.open,
    close: r.close
  }));
  return { info, controls, cue };
}

// Reads one club's row of an Audax calendar page. The row is: club | JAN ... DEC | summary.
// A ride is a link ("17 - 400" pointing to event-e-NNNNN) once its event page exists, and plain text before that.
function parseCalendar(html, year, club) {
  const cells = html.split(/<t[dh][\s>]/i).slice(1);          // works even if a closing tag is missing
  const at = cells.findIndex(c => clean(c).toLowerCase().includes(club.toLowerCase()));
  if (at < 0) return [];
  const rides = [];
  const pad = n => String(n).padStart(2, "0");
  for (let month = 1; month <= 12; month++) {
    const cell = cells[at + month];
    if (cell === undefined) break;
    const found = [];
    const rest = cell.replace(/<a\b[^>]*href=["'][^"']*event-e-(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, (_, id, inner) => {
      const t = clean(inner).match(/(\d{1,2})\s*-\s*(\d{2,4}|Fl[eè]che)\b/i);
      if (t) found.push({ id, day: Number(t[1]), dist: t[2] });
      return " ";
    });
    for (const t of clean(rest).matchAll(/(\d{1,2})\s*-\s*(\d{2,4}|Fl[eè]che)\b/gi)) {
      found.push({ id: null, day: Number(t[1]), dist: t[2] });
    }
    for (const f of found) {
      if (f.day < 1 || f.day > 31) continue;
      rides.push({
        year, month, day: f.day,
        date: `${year}-${pad(month)}-${pad(f.day)}`,
        distance: /^fl/i.test(f.dist) ? "Fleche" : f.dist,
        id: f.id
      });
    }
  }
  return rides;
}
// Reads EVERY club's row of an Audax calendar page (used by the all-clubs view; parseCalendar above is untouched).
// Each table row is: club | JAN ... DEC | summary. We learn where the club-name cell sits from our own club's row.
function parseAllClubs(html, year) {
  const rows = html.split(/<tr\b[^>]*>/i).slice(1).map(r => r.split(/<t[dh]\b[^>]*>/i).slice(1));
  const own = rows.map(cells => cells.findIndex(c => clean(c).toLowerCase().includes(CLUB.toLowerCase()))).find(i => i >= 0);
  const nameAt = own === undefined ? 0 : own;
  const pad = n => String(n).padStart(2, "0");
  const clubs = [];
  for (const cells of rows) {
    if (cells.length < nameAt + 13) continue;
    const nameCell = cells[nameAt];
    const city = clean((nameCell.match(/<strong>([\s\S]*?)<\/strong>/i) || [])[1] || "");
    const name = clean(nameCell.replace(/<strong>[\s\S]*?<\/strong>/i, " "));      // club name; the city is the bold part
    if (!name || /^(jan|club|month)/i.test(name) || name.length > 80) continue;
    const rides = [];
    for (let month = 1; month <= 12; month++) {
      const found = [];
      const rest = cells[nameAt + month].replace(/<a\b[^>]*href=["'][^"']*event-e-(\d+)[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi, (_, id, inner) => {
        const t = clean(inner).match(/(\d{1,2})\s*-\s*(\d{2,4}|Fl[e\u00e8]che)\b/i);
        if (t) found.push({ id, day: Number(t[1]), dist: t[2] });
        return " ";
      });
      for (const t of clean(rest).matchAll(/(\d{1,2})\s*-\s*(\d{2,4}|Fl[e\u00e8]che)\b/gi)) found.push({ id: null, day: Number(t[1]), dist: t[2] });
      for (const f of found) {
        if (f.day < 1 || f.day > 31) continue;
        rides.push({ year, month, day: f.day, date: `${year}-${pad(month)}-${pad(f.day)}`, distance: /^fl/i.test(f.dist) ? "Fleche" : f.dist, id: f.id });
      }
    }
    clubs.push({ name, city, rides });
  }
  return clubs;
}
// Finds the address of another year's calendar from the "Previous Years" / next-year links on the calendar home page
function findYearLink(html, year) {
  const m = html.match(new RegExp(`<a\\b[^>]*href=["']([^"']+)["'][^>]*>\\s*${year}\\s*<\\/a>`, "i"));
  return m ? m[1] : "";
}
// ---- parse end ----

const pad2 = n => String(n).padStart(2, "0");
const daysAgoISO = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

function extract(html, regex) {
  const match = html.match(regex);
  return match ? clean(match[1]) : "";
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed =
    /^https:\/\/([a-z0-9-]+\.)?sr-brm(-v\d+)?\.pages\.dev$/i.test(origin) ||   // your site, its versions and previews
    origin.startsWith("http://localhost");
  return {
    "Access-Control-Allow-Origin": allowed ? origin : "https://sr-brm-v3.pages.dev",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin"
  };
}

function json(request, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request), ...extra }
  });
}

async function fetchText(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { "User-Agent": UA, ...(init.headers || {}) }
    });
    if (!res.ok) throw new Error(`Source site returned ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// ---------- scraping ----------

async function scrapeEvent(id) {
  const html = await fetchText(`${SOURCE}/event-e-${id}`);

  const riders = [];
  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cols = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => clean(x[1]));
    if (cols.length >= 7 && cols[1]) {
      riders.push({ seq: cols[0], name: cols[1], air: cols[2], fee: cols[3], medal: cols[4], result: cols[5], club: cols[6] });
    }
  }

  // hidden values of the "View route" button
  const hidden = name => {
    const tag = html.match(new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, "i"));
    const v = tag && tag[0].match(/value=["']([^"']*)["']/i);
    return v ? v[1] : "";
  };

  const title = extract(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const d = title.match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})/);
  const mon = d && MONTH_NUM[d[2].toLowerCase()];

  return {
    id: String(id),
    title,
    distance: (title.match(/^\s*(\d{2,4}|Fl[eè]che)/i) || [])[1] || "",
    date: mon ? `${d[3]}-${pad2(mon)}-${pad2(d[1])}` : "",
    rideName: extract(html, /<h4[^>]*>([^<]*)<\/h4>\s*<form[^>]*route-card/i),             // the name/tag right above "View route"
    registrationClose: extract(html, /Registration closes on:\s*([\s\S]*?)<\/h4>/i),
    startTime: extract(html, /Start Time:\s*([\s\S]*?)<\/h4>/i),
    startLocation: extract(html, /Starting Point<\/strong><br ?\/?>([\s\S]*?)<\/p>/i),
    routeMap: (html.match(/https?:\/\/ridewithgps\.com\/routes\/\d+/i) || [])[0] || "",
    calendarId: hidden("calendarID") || String(id),
    routeId: hidden("routeID"),
    riderCount: riders.length,
    riders,
    fetchedAt: new Date().toISOString()
  };
}

async function scrapeRoute(id, ctx) {
  const { data: ev } = await getEvent(id, ctx);
  if (!ev.routeId) throw new Error("This event has no route card yet");
  const html = await fetchText(`${SOURCE}/route-card.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Origin": SOURCE,
      "Referer": `${SOURCE}/event-e-${id}`
    },
    body: new URLSearchParams({ calendarID: ev.calendarId, routeID: ev.routeId }).toString()
  });
  const card = parseRouteCard(html);
  if (!card.cue.length) throw new Error("The route card had no rows");
  return { id: String(id), ...card, fetchedAt: new Date().toISOString() };
}

async function scrapeCalendar() {
  const rides = [];
  const errors = [];
  const add = (year, html) => {
    const list = parseCalendar(html, year, CLUB);
    if (!list.length) errors.push(`${year}: no rides found for ${CLUB}`);
    rides.push(...list);
  };

  let home = "";
  try { home = await fetchText(CALENDAR_HOME); } catch (err) { errors.push(`current year: ${err.message}`); }
  const homeYear = Number((home.match(/Calendar for (\d{4})/i) || [])[1]) || new Date().getUTCFullYear();
  if (home) add(homeYear, home);

  const others = [];
  for (let y = homeYear - YEARS_BACK; y <= homeYear + YEARS_AHEAD; y++) if (y !== homeYear) others.push(y);
  await Promise.all(others.map(async year => {
    const link = findYearLink(home, year);
    const url = link ? new URL(link, `${SOURCE}/`).href : `${SOURCE}/events-ec-${year}`;
    try { add(year, await fetchText(url)); } catch (err) { errors.push(`${year}: ${err.message}`); }
  }));

  rides.sort((a, b) => a.date.localeCompare(b.date) || a.distance.localeCompare(b.distance));
  return { club: CLUB, years: [homeYear - YEARS_BACK, homeYear + YEARS_AHEAD], rides, errors, fetchedAt: new Date().toISOString() };
}

// All clubs, this year and next year. Kept separate from scrapeCalendar so the existing /calendar cannot be affected.
async function scrapeAllClubs() {
  const errors = [];
  let home = "";
  try { home = await fetchText(CALENDAR_HOME); } catch (err) { errors.push(`current year: ${err.message}`); }
  const homeYear = Number((home.match(/Calendar for (\d{4})/i) || [])[1]) || new Date().getUTCFullYear();
  const pages = [];
  if (home) pages.push([homeYear, home]);
  for (const y of [homeYear - 1, homeYear + 1]) {
    const link = findYearLink(home, y);
    try { pages.push([y, await fetchText(link ? new URL(link, `${SOURCE}/`).href : `${SOURCE}/events-ec-${y}`)]); } catch (err) { errors.push(`${y}: ${err.message}`); }
  }
  const byName = new Map();
  for (const [year, html] of pages) {
    for (const c of parseAllClubs(html, year)) {
      const key = `${c.city}|${c.name}`;
      if (!byName.has(key)) byName.set(key, { name: c.name, city: c.city, rides: [] });
      byName.get(key).rides.push(...c.rides);
    }
  }
  const clubs = [...byName.values()].map(({ name, city, rides }) => ({
    name, city, home: name.toLowerCase().includes(CLUB.toLowerCase()),
    rides: rides.sort((a, b) => a.date.localeCompare(b.date) || a.distance.localeCompare(b.distance))
  })).sort((a, b) => a.city.localeCompare(b.city) || a.name.localeCompare(b.name));
  if (!clubs.length) errors.push("no clubs found on the Audax calendar");
  return { years: [homeYear - 1, homeYear, homeYear + 1], clubCount: clubs.length, clubs, errors, fetchedAt: new Date().toISOString() };
}

// Returns cached data when fresh, otherwise produces it and caches it.
async function cached(key, ttl, ctx, produce) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.sr-brm.internal/${key}`);
  const hit = await cache.match(cacheKey);
  if (hit) return { data: await hit.json(), cache: "HIT" };
  const data = await produce();
  const seconds = typeof ttl === "function" ? ttl(data) : ttl;
  const res = new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${seconds}` }
  });
  ctx.waitUntil(cache.put(cacheKey, res));
  return { data, cache: "MISS" };
}
const getEvent = (id, ctx) => cached(`ev2/${id}`, d => (d.date && d.date < daysAgoISO(2) ? 21600 : CACHE_TTL), ctx, () => scrapeEvent(id));
const getRoute = (id, ctx) => cached(`route-v4/${id}`, ROUTE_TTL, ctx, () => scrapeRoute(id, ctx));
const getAllClubs = ctx => cached("allclubs-v3", d => (d.errors.length ? 120 : CALENDAR_TTL), ctx, () => scrapeAllClubs());
const getCalendar = ctx => cached("calendar-v1", d => (d.errors.length ? 120 : CALENDAR_TTL), ctx, () => scrapeCalendar());

// ---------- team area, control times and tracking ----------
const LIMIT_H = { "100": 7.5, "150": 10.5, "200": 13.5, "300": 20, "400": 27, "600": 40, "1000": 75, "1200": 90, Fleche: 24 };   // time limit in hours
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); if (s.length % 4 === 1) throw new Error("Invalid base64url data."); return Uint8Array.from(atob(s.padEnd(Math.ceil(s.length / 4) * 4, "=")), c => c.charCodeAt(0)); };
const same = (a, b) => { a = String(a); b = String(b); let x = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) x |= (a.charCodeAt(i % (a.length || 1)) || 0) ^ (b.charCodeAt(i % (b.length || 1)) || 0); return x === 0; };
const sameAir = (a, b) => String(a).trim().replace(/^0+/, "") === String(b).trim().replace(/^0+/, "");
const validAir = a => /^[0-9A-Za-z-]{1,12}$/.test(a);
const newCode = () => { const a = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; return [...crypto.getRandomValues(new Uint8Array(8))].map(x => a[x % a.length]).join(""); };
const normEmail = s => String(s || "").trim().toLowerCase();
const randomToken = () => b64u(crypto.getRandomValues(new Uint8Array(32)));
const hash = async s => b64u(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function passwordHash(password, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return b64u(await crypto.subtle.deriveBits({ name: "PBKDF2", salt: unb64u(salt), iterations: 100000, hash: "SHA-256" }, key, 256));
}
async function whoIs(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token || !env.DB) return null;
  const d = await db(env), digest = await hash(token);
  const row = await d.prepare("SELECT u.email, u.role, u.status, u.clubs FROM team_sessions s JOIN team_users u ON u.email=s.email WHERE s.token_hash=? AND s.expires>? AND u.status='active'")
    .bind(digest, Date.now()).first();
  return row || null;
}

let dbReady = false;
async function db(env) {                  // the tables are created automatically the first time
  if (!env.DB) return null;
  if (!dbReady) {
    const q = s => env.DB.prepare(s);
    await env.DB.batch([
      q("CREATE TABLE IF NOT EXISTS crossings (id INTEGER PRIMARY KEY AUTOINCREMENT, ride_id TEXT NOT NULL, control_no INTEGER NOT NULL, air TEXT NOT NULL, ts INTEGER NOT NULL, entered_by TEXT NOT NULL, created INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)"),
      q("CREATE INDEX IF NOT EXISTS idx_crossings_ride ON crossings (ride_id, deleted)"),
      q("CREATE TABLE IF NOT EXISTS tracking_codes (token TEXT PRIMARY KEY, air TEXT NOT NULL, name TEXT, created INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1)"),
      q("CREATE TABLE IF NOT EXISTS positions (id INTEGER PRIMARY KEY AUTOINCREMENT, ride_id TEXT NOT NULL, air TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, speed REAL, batt REAL)"),
      q("CREATE INDEX IF NOT EXISTS idx_positions_ride ON positions (ride_id, air, ts)"),
      q("CREATE TABLE IF NOT EXISTS rider_progress (ride_id TEXT NOT NULL, air TEXT NOT NULL, km REAL NOT NULL DEFAULT 0, last_lat REAL NOT NULL, last_lon REAL NOT NULL, last_ts INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (ride_id, air))"),
      q("CREATE TABLE IF NOT EXISTS ride_routes (ride_id TEXT PRIMARY KEY, points_json TEXT NOT NULL, point_count INTEGER NOT NULL, updated_by TEXT NOT NULL, updated INTEGER NOT NULL)"),
      q("CREATE TABLE IF NOT EXISTS login_fails (ip TEXT NOT NULL, ts INTEGER NOT NULL)"),
      q("CREATE TABLE IF NOT EXISTS team_users (email TEXT PRIMARY KEY, role TEXT NOT NULL, status TEXT NOT NULL, salt TEXT, password_hash TEXT, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
      q("CREATE TABLE IF NOT EXISTS team_auth_tokens (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, kind TEXT NOT NULL, expires INTEGER NOT NULL, created_by TEXT, created_at INTEGER NOT NULL)"),
      q("CREATE INDEX IF NOT EXISTS idx_team_auth_email ON team_auth_tokens (email, kind)"),
      q("CREATE TABLE IF NOT EXISTS team_sessions (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires INTEGER NOT NULL, created_at INTEGER NOT NULL)"),
      q("CREATE INDEX IF NOT EXISTS idx_team_sessions_email ON team_sessions (email)"),
      q("CREATE TABLE IF NOT EXISTS rider_marks (id INTEGER PRIMARY KEY AUTOINCREMENT, ride_id TEXT NOT NULL, air TEXT NOT NULL, mark TEXT NOT NULL, ts INTEGER NOT NULL, entered_by TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)"),
      q("CREATE INDEX IF NOT EXISTS idx_marks_ride ON rider_marks (ride_id, deleted)")
    ]);
    const cols = (await env.DB.prepare("PRAGMA table_info(team_users)").all()).results || [];
    if (!cols.some(c => c.name === "clubs")) await env.DB.prepare("ALTER TABLE team_users ADD COLUMN clubs TEXT").run();   // which clubs an organiser may control (JSON list); empty = the home club only
    dbReady = true;
  }
  return env.DB;
}

// Club access: administrators control every club; everyone else only the clubs listed for them (the home club until an administrator says otherwise)
const clubKeyOf = c => `${c.city}|${c.name}`;
async function clubsFor(who, ctx) {
  if (who.role === "admin") return "*";
  let list = null;
  try { list = who.clubs ? JSON.parse(who.clubs) : null; } catch (_) {}
  if (Array.isArray(list)) return list;
  const { data } = await getAllClubs(ctx), home = data.clubs.find(c => c.home);
  return home ? [clubKeyOf(home)] : [];
}
async function mayControl(who, ctx, rideId) {
  const allowed = await clubsFor(who, ctx);
  if (allowed === "*") return true;
  const { data } = await getAllClubs(ctx);
  const c = data.clubs.find(x => x.rides.some(r => String(r.id) === String(rideId)));
  return !!c && allowed.includes(clubKeyOf(c));
}

// Control times: anyone can read them, only the signed-in team can add or remove
async function handleCrossings(request, env, rideId) {
  const d = await db(env);
  if (!d) return json(request, { ready: false, crossings: [] });
  const team = await whoIs(request, env);
  const { results } = await d.prepare("SELECT id, control_no, air, ts, entered_by FROM crossings WHERE ride_id = ? AND deleted = 0 ORDER BY ts").bind(rideId).all();
  const marks = (await d.prepare("SELECT air, mark FROM rider_marks WHERE ride_id = ? AND deleted = 0").bind(rideId).all()).results;   // team-set "dns" / "dnf"
  const progress = (await d.prepare("SELECT air, ROUND(km, 2) AS km, updated AS ts FROM rider_progress WHERE ride_id = ? ORDER BY km DESC").bind(rideId).all()).results;
  return json(request, {
    ready: true,
    marks,
    progress,
    crossings: results.map(r => team ? { id: r.id, no: r.control_no, air: r.air, ts: r.ts, by: r.entered_by } : { no: r.control_no, air: r.air, ts: r.ts })
  }, 200, { "Cache-Control": "no-store" });
}

async function handleTeam(request, env, b, c, ctx) {
  const d = await db(env);
  if (!d) return json(request, { error: "The database is not connected to the Worker yet." }, 503);
  const post = request.method === "POST";
  const body = post ? await request.json().catch(() => ({})) : {};
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (b === "bootstrap" && c === "status" && !post) {
    const active = await d.prepare("SELECT 1 AS active FROM team_users WHERE status='active' LIMIT 1").first();
    return json(request, { available: !active }, 200, { "Cache-Control": "no-store" });
  }
  const blocked = async () => { const r = await d.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE ip=? AND ts>?").bind(ip, Date.now() - 15 * 60e3).first(); return r && r.n >= 8; };

  const sendMail = async (to, subject, token, kind) => {
    if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD || !env.APP_ORIGIN) throw new Error("Gmail email delivery is not configured yet.");
    const link = `${String(env.APP_ORIGIN).replace(/\/$/, "")}/#team?${kind}=${encodeURIComponent(token)}`;
    const action = kind === "invite" ? "Set up your SR BRM team account" : "Reset your SR BRM password";
    const html = `<p>${action}</p><p><a href="${link}">${kind === "invite" ? "Set password" : "Reset password"}</a></p><p>This link expires in 60 minutes and can only be used once.</p>`;
    const socket = connect({ hostname: "smtp.gmail.com", port: 465 }, { secureTransport: "on" });
    const reader = socket.readable.getReader(), writer = socket.writable.getWriter();
    let pending = "";
    const response = async expected => {
      const lines = [];
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Gmail closed the email connection.");
          pending += new TextDecoder().decode(chunk.value, { stream: true });
          continue;
        }
        const line = pending.slice(0, end); pending = pending.slice(end + 2); lines.push(line);
        if (/^\d{3} /.test(line)) {
          const code = Number(line.slice(0, 3));
          if (code !== expected) throw new Error("Gmail could not send the email (SMTP " + code + ").");
          return lines.join("\n");
        }
      }
    };
    const command = async (value, expected) => { await writer.write(enc.encode(value + "\r\n")); return response(expected); };
    try {
      await response(220);
      await command("EHLO sr-brm-v3.pages.dev", 250);
      await command("AUTH LOGIN", 334);
      await command(btoa(String(env.GMAIL_USER)), 334);
      await command(btoa(String(env.GMAIL_APP_PASSWORD).replace(/\s/g, "")), 235);
      await command(`MAIL FROM:<${env.GMAIL_USER}>`, 250);
      await command(`RCPT TO:<${to}>`, 250);
      await command("DATA", 354);
      const message = [
        `From: SR BRM Team <${env.GMAIL_USER}>`, `To: ${to}`, `Subject: ${subject}`,
        "MIME-Version: 1.0", "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "",
        html.replace(/\r?\n/g, "\r\n").replace(/\r\n\./g, "\r\n..")
      ].join("\r\n");
      await writer.write(enc.encode(message + "\r\n.\r\n"));
      await response(250);
      await command("QUIT", 221);
    } finally {
      try { reader.releaseLock(); } catch (_) {}
      try { writer.releaseLock(); } catch (_) {}
      try { await socket.close(); } catch (_) {}
    }
  };
  const issueMail = async (email, kind, who) => {
    const raw = randomToken(), expires = Date.now() + 3600e3;
    await d.prepare("DELETE FROM team_auth_tokens WHERE email=? AND kind=?").bind(email, kind).run();
    await d.prepare("INSERT INTO team_auth_tokens (token_hash,email,kind,expires,created_by,created_at) VALUES (?,?,?,?,?,?)").bind(await hash(raw), email, kind, expires, who?.email || null, Date.now()).run();
    try { await sendMail(email, kind === "invite" ? "Your SR BRM team invitation" : "Reset your SR BRM password", raw, kind); }
    catch (err) { await d.prepare("DELETE FROM team_auth_tokens WHERE token_hash=?").bind(await hash(raw)).run(); throw err; }
  };
  if (b === "bootstrap" && post) {
    if (await blocked()) return json(request, { error: "Too many requests. Try again in 15 minutes." }, 429);
    await d.prepare("INSERT INTO login_fails (ip,ts) VALUES (?,?)").bind(ip,Date.now()).run();
    if (await d.prepare("SELECT COUNT(*) AS n FROM team_users WHERE status='active'").first().then(x => x.n)) return json(request, { error: "Initial setup is already complete." }, 409);
    const email = normEmail(env.BOOTSTRAP_ADMIN_EMAIL);
    if (!email || normEmail(body.email) !== email) return json(request, { error: "This email is not configured as the initial administrator." }, 403);
    await d.prepare("INSERT OR IGNORE INTO team_users (email,role,status,created_at,updated_at) VALUES (?,'admin','invited',?,?)").bind(email, Date.now(), Date.now()).run();
    try { await issueMail(email, "invite", null); } catch (err) { return json(request, { error: err.message }, 503); }
    return json(request, { ok: true, message: "Check your email for the account setup link." });
  }
  if (b === "login" && post) {
    if (!post) return json(request, { error: "Method not allowed" }, 405);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const recent = await d.prepare("SELECT COUNT(*) AS n FROM login_fails WHERE ip = ? AND ts > ?").bind(ip, Date.now() - 15 * 60e3).first();
    if (recent && recent.n >= 8) return json(request, { error: "Too many failed attempts. Try again in 15 minutes." }, 429);
    const email = normEmail(body.email), password = String(body.password || ""), person = email.length <= 254 ? await d.prepare("SELECT email,role,status,salt,password_hash FROM team_users WHERE email=?").bind(email).first() : null;
    const candidate = await passwordHash(password.length <= 200 ? password : "", person?.salt || "AAAAAAAAAAAAAAAAAAAAAA");
    if (!person || person.status !== "active" || !same(candidate, person.password_hash || "")) {
      await d.prepare("INSERT INTO login_fails (ip, ts) VALUES (?, ?)").bind(ip, Date.now()).run();
      return json(request, { error: "Email or password is incorrect." }, 401);
    }
    const token = randomToken();
    await d.prepare("DELETE FROM team_sessions WHERE expires<=?").bind(Date.now()).run();
    await d.prepare("INSERT INTO team_sessions (token_hash,email,expires,created_at) VALUES (?,?,?,?)").bind(await hash(token), email, Date.now() + 12 * 3600e3, Date.now()).run();
    return json(request, { email, role: person.role, token });
  }

  if ((b === "activate" || b === "reset") && post) {
    const raw = String(body.token || ""), row = await d.prepare("SELECT token_hash,email,kind,expires FROM team_auth_tokens WHERE token_hash=? AND kind=? AND expires>?").bind(await hash(raw), b === "activate" ? "invite" : "reset", Date.now()).first();
    const password = String(body.password || "");
    if (!row) return json(request, { error: "This link is invalid or expired. Ask an administrator for a new one." }, 400);
    if (password.length < 12 || password.length > 200) return json(request, { error: "Use a password between 12 and 200 characters." }, 400);
    const salt = b64u(crypto.getRandomValues(new Uint8Array(16))), digest = await passwordHash(password, salt);
    await d.batch([
      d.prepare("UPDATE team_users SET salt=?,password_hash=?,status='active',updated_at=? WHERE email=?").bind(salt, digest, Date.now(), row.email),
      d.prepare("DELETE FROM team_auth_tokens WHERE email=?").bind(row.email),
      d.prepare("DELETE FROM team_sessions WHERE email=?").bind(row.email)
    ]);
    const token = randomToken();
    await d.prepare("INSERT INTO team_sessions (token_hash,email,expires,created_at) VALUES (?,?,?,?)").bind(await hash(token), row.email, Date.now() + 12 * 3600e3, Date.now()).run();
    const user = await d.prepare("SELECT role FROM team_users WHERE email=?").bind(row.email).first();
    return json(request, { email: row.email, role: user.role, token });
  }
  if (b === "forgot" && post) {
    if (await blocked()) return json(request, { error: "Too many requests. Try again in 15 minutes." }, 429);
    await d.prepare("INSERT INTO login_fails (ip,ts) VALUES (?,?)").bind(ip,Date.now()).run();
    const email = normEmail(body.email), user = await d.prepare("SELECT email,status FROM team_users WHERE email=? AND status='active'").bind(email).first();
    if (user) { try { await issueMail(email, "reset", null); } catch (_) {} }
    return json(request, { ok: true, message: "If that active account exists, a password reset link is on its way." });
  }

  const who = await whoIs(request, env);
  if (!who) return json(request, { error: "Please sign in" }, 401);
  if (b === "me") return json(request, { email: who.email, role: who.role, clubs: await clubsFor(who, ctx) });
  if (b === "logout" && post) { await d.prepare("DELETE FROM team_sessions WHERE token_hash=?").bind(await hash((request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""))).run(); return json(request, { ok: true }); }
  if (b === "password" && post) {
    const old = String(body.currentPassword || ""), user = await d.prepare("SELECT salt,password_hash FROM team_users WHERE email=?").bind(who.email).first();
    if (!same(await passwordHash(old, user.salt), user.password_hash)) return json(request, { error: "Current password is incorrect." }, 401);
    const next = String(body.password || ""); if (next.length < 12 || next.length > 200) return json(request, { error: "Use a password between 12 and 200 characters." }, 400);
    const salt = b64u(crypto.getRandomValues(new Uint8Array(16))), digest = await passwordHash(next, salt);
    await d.batch([d.prepare("UPDATE team_users SET salt=?,password_hash=?,updated_at=? WHERE email=?").bind(salt,digest,Date.now(),who.email), d.prepare("DELETE FROM team_sessions WHERE email=?").bind(who.email)]);
    return json(request, { ok: true });
  }
  if (b === "users") {
    if (who.role !== "admin") return json(request, { error: "Administrator access required." }, 403);
    if (!post) { const { results } = await d.prepare("SELECT email,role,status,created_at,clubs FROM team_users ORDER BY email").all();
      const users = []; for (const u of results) users.push({ email: u.email, role: u.role, status: u.status, created_at: u.created_at, clubs: await clubsFor(u, ctx) });
      return json(request, { users }); }
    const email = normEmail(body.email), role = body.role === "admin" ? "admin" : "editor";
    const clubsJson = role === "admin" || !Array.isArray(body.clubs) ? null : JSON.stringify([...new Set(body.clubs.map(x => String(x).slice(0, 160)))].slice(0, 120));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(request, { error: "Enter a valid email address." }, 400);
    if (email === who.email && role !== "admin") return json(request, { error: "You cannot remove your own administrator access." }, 400);
    const existing = await d.prepare("SELECT role,status FROM team_users WHERE email=?").bind(email).first();
    if (existing?.status === "active") {
      await d.prepare("UPDATE team_users SET role=?,clubs=?,updated_at=? WHERE email=?").bind(role,clubsJson,Date.now(),email).run();
      return json(request, { ok: true, message: "Access updated." });
    }
    await d.prepare("INSERT INTO team_users (email,role,status,created_by,created_at,updated_at,clubs) VALUES (?,?,'invited',?,?,?,?) ON CONFLICT(email) DO UPDATE SET clubs=excluded.clubs,role=excluded.role,status=CASE WHEN team_users.status='active' THEN team_users.status ELSE 'invited' END,updated_at=excluded.updated_at")
      .bind(email,role,who.email,Date.now(),Date.now(),clubsJson).run();
    try { await issueMail(email,"invite",who); } catch (err) { return json(request, { error: err.message }, 503); }
    return json(request, { ok: true });
  }
  if (b === "user" && post) {
    if (who.role !== "admin") return json(request, { error: "Administrator access required." }, 403);
    const email = normEmail(body.email);
    if (email === who.email && body.action === "disable") return json(request, { error: "You cannot disable your own account." }, 400);
    if (body.action === "disable") {
      await d.batch([d.prepare("UPDATE team_users SET status='disabled',updated_at=? WHERE email=?").bind(Date.now(),email), d.prepare("DELETE FROM team_sessions WHERE email=?").bind(email), d.prepare("DELETE FROM team_auth_tokens WHERE email=?").bind(email)]);
      return json(request, { ok: true });
    }
    const target = await d.prepare("SELECT email,status FROM team_users WHERE email=?").bind(email).first();
    if (!target) return json(request, { error: "User not found." }, 404);
    try { await issueMail(email,"invite",who); } catch (err) { return json(request, { error: err.message }, 503); }
    return json(request, { ok: true });
  }

  if (b === "crossing" && post) {                                   // record, correct or remove a control time
    if (c === "delete") {
      const row = await d.prepare("SELECT ride_id FROM crossings WHERE id = ?").bind(Number(body.id)).first();
      if (row && !await mayControl(who, ctx, row.ride_id)) return json(request, { error: "You can only change rides of your own club." }, 403);
      await d.prepare("UPDATE crossings SET deleted = 1 WHERE id = ?").bind(Number(body.id)).run();
      return json(request, { ok: true });
    }
    const rideId = String(body.rideId || ""), no = Number(body.controlNo), air = String(body.air || "").trim();
    if (!/^\d{3,6}$/.test(rideId) || !Number.isInteger(no) || no < 1 || no > 500 || !validAir(air)) return json(request, { error: "The ride, control or AIR number is not valid." }, 400);
    if (!await mayControl(who, ctx, rideId)) return json(request, { error: "You can only change rides of your own club." }, 403);
    const ts = Number(body.ts) || Date.now();
    if (ts > Date.now() + 10 * 60e3) return json(request, { error: "That time is in the future." }, 400);
    const isFirstStart = no === 1 && !await d.prepare("SELECT 1 AS yes FROM crossings WHERE ride_id=? AND control_no=1 AND air=? AND deleted=0 LIMIT 1").bind(rideId, air).first();
    await d.batch([
      d.prepare("UPDATE crossings SET deleted = 1 WHERE ride_id = ? AND control_no = ? AND air = ? AND deleted = 0").bind(rideId, no, air),
      d.prepare("INSERT INTO crossings (ride_id, control_no, air, ts, entered_by, created) VALUES (?, ?, ?, ?, ?, ?)").bind(rideId, no, air, ts, who.email, Date.now()),
      d.prepare("UPDATE rider_marks SET deleted = 1 WHERE ride_id = ? AND air = ? AND mark = 'dns' AND deleted = 0").bind(rideId, air)
    ]);
    if (isFirstStart) await d.batch([
      d.prepare("DELETE FROM positions WHERE ride_id=? AND air=?").bind(rideId, air),
      d.prepare("DELETE FROM rider_progress WHERE ride_id=? AND air=?").bind(rideId, air)
    ]);
    return json(request, { ok: true });
  }

  if (b === "mark" && post) {                                       // team sets a rider as "did not start" / "did not finish", or clears it
    const rideId = String(body.rideId || ""), air = String(body.air || "").trim(), mark = String(body.mark || "");
    if (!/^\d{3,6}$/.test(rideId) || !validAir(air) || !["dns", "dnf", "clear"].includes(mark)) return json(request, { error: "The ride, rider or status is not valid." }, 400);
    if (!await mayControl(who, ctx, rideId)) return json(request, { error: "You can only change rides of your own club." }, 403);
    const ops = [d.prepare("UPDATE rider_marks SET deleted = 1 WHERE ride_id = ? AND air = ? AND deleted = 0").bind(rideId, air)];
    if (mark !== "clear") ops.push(d.prepare("INSERT INTO rider_marks (ride_id, air, mark, ts, entered_by) VALUES (?, ?, ?, ?, ?)").bind(rideId, air, mark, Date.now(), who.email));
    await d.batch(ops);
    return json(request, { ok: true });
  }

  if (b === "codes") {                                              // personal tracking codes for riders who agreed to be tracked
    if (!post) {
      const { results } = await d.prepare("SELECT token, air, name, created FROM tracking_codes WHERE active = 1 ORDER BY created DESC").all();
      return json(request, { codes: results });
    }
    const air = String(body.air || "").trim();
    if (!validAir(air)) return json(request, { error: "AIR number is not valid." }, 400);
    if (c === "revoke") { await d.prepare("UPDATE tracking_codes SET active = 0 WHERE air = ?").bind(air).run(); return json(request, { ok: true }); }
    const have = await d.prepare("SELECT token FROM tracking_codes WHERE air = ? AND active = 1").bind(air).first();
    if (have) return json(request, { token: have.token });
    const token = newCode();
    await d.prepare("INSERT INTO tracking_codes (token, air, name, created) VALUES (?, ?, ?, ?)").bind(token, air, String(body.name || "").slice(0, 80), Date.now()).run();
    return json(request, { token });
  }

  if (b === "tracking" && /^\d{3,6}$/.test(c || "")) {              // latest known position of each tracked rider
    if (!await mayControl(who, ctx, c)) return json(request, { error: "You can only see rides of your own club." }, 403);
    const { data: cal } = await getCalendar(ctx);
    const ride = cal.rides.find(r => String(r.id) === c);
    if (!ride) return json(request, { positions: [] }, 200, { "Cache-Control": "no-store" });
    const { data: ev } = await getEvent(c, ctx);
    const t = (ev.startTime || "").match(/(\d{1,2}):(\d{2})/);
    const start = Date.parse(`${ride.date}T${t ? `${pad2(t[1])}:${t[2]}` : "06:00"}:00+05:30`);
    const end = start + (LIMIT_H[ride.distance] ?? 24) * 3600e3;
    if (Date.now() >= end) return json(request, { positions: [] }, 200, { "Cache-Control": "no-store" });
    const { results } = await d.prepare(
      "SELECT p.air, p.ts, p.lat, p.lon, p.speed, p.batt, COALESCE(g.km, 0) AS km FROM positions p JOIN (SELECT air, MAX(ts) AS m FROM positions WHERE ride_id = ? GROUP BY air) x ON p.air = x.air AND p.ts = x.m LEFT JOIN rider_progress g ON g.ride_id=p.ride_id AND g.air=p.air WHERE p.ride_id = ?"
    ).bind(c, c).all();
    return json(request, { positions: results }, 200, { "Cache-Control": "no-store" });
  }
  if (b === "route" && /^\d{3,6}$/.test(c || "")) {                  // private route geometry for the team map
    if (!await mayControl(who, ctx, c)) return json(request, { error: "You can only see rides of your own club." }, 403);
    if (!post) {
      const row = await d.prepare("SELECT points_json, point_count, updated, updated_by FROM ride_routes WHERE ride_id=?").bind(c).first();
      return json(request, { route: row ? { points: JSON.parse(row.points_json), pointCount: row.point_count, updated: row.updated, updatedBy: row.updated_by } : null }, 200, { "Cache-Control": "no-store" });
    }
    if (who.role !== "admin") return json(request, { error: "Only an administrator can change the route file." }, 403);
    const points = Array.isArray(body.points) ? body.points : [];
    if (points.length < 2 || points.length > 3000 || points.some(p => !Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || Math.abs(p[0]) > 90 || Math.abs(p[1]) > 180))
      return json(request, { error: "The GPX route must contain 2 to 3,000 valid track points." }, 400);
    await d.prepare("INSERT INTO ride_routes (ride_id,points_json,point_count,updated_by,updated) VALUES (?,?,?,?,?) ON CONFLICT(ride_id) DO UPDATE SET points_json=excluded.points_json,point_count=excluded.point_count,updated_by=excluded.updated_by,updated=excluded.updated")
      .bind(c, JSON.stringify(points), points.length, who.email, Date.now()).run();
    return json(request, { ok: true, pointCount: points.length });
  }
  return json(request, { error: "Not found" }, 404);
}

// Is this rider registered for a ride that is running right now (start time up to the time limit, with a margin)?
async function activeRideFor(air, ctx) {
  const { data: cal } = await getCalendar(ctx);
  const now = Date.now();
  for (const r of cal.rides) {
    if (!r.id) continue;
    const day = Date.parse(`${r.date}T00:00:00+05:30`);
    if (day > now + 36 * 3600e3 || day < now - 4 * 864e5) continue;
    const { data: ev } = await getEvent(r.id, ctx);
    const t = (ev.startTime || "").match(/(\d{1,2}):(\d{2})/);
    const start = Date.parse(`${r.date}T${t ? `${pad2(t[1])}:${t[2]}` : "06:00"}:00+05:30`);
    const end = start + (LIMIT_H[r.distance] ?? 24) * 3600e3;
    if (now < start - 3 * 3600e3 || now >= end) continue;
    if ((ev.riders || []).some(x => sameAir(x.air, air))) return { id: r.id };
  }
  return null;
}

function kmBetween(lat1, lon1, lat2, lon2) {
  const rad = x => x * Math.PI / 180, dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function trackingEnabled(d, env, rideId, air, ctx) {
  const mark = await d.prepare("SELECT mark FROM rider_marks WHERE ride_id=? AND air=? AND deleted=0 ORDER BY ts DESC LIMIT 1").bind(rideId, air).first();
  if (mark && ["dns", "dnf"].includes(mark.mark)) return false;
  const route = env.STAGING_MODE === "true" && rideId === TEST_RIDE_ID
    ? virtualTestRoute()
    : (await getRoute(rideId, ctx)).data;
  const controls = route?.controls || [];
  const startNo = Number(controls[0]?.no) || 1;
  const started = await d.prepare("SELECT 1 AS yes FROM crossings WHERE ride_id=? AND air=? AND control_no=? AND deleted=0 LIMIT 1").bind(rideId, air, startNo).first();
  if (!started) return false;
  if (controls.length > 1) {
    const lastNo = Number(controls[controls.length - 1]?.no) || controls.length;
    const finished = await d.prepare("SELECT 1 AS yes FROM crossings WHERE ride_id=? AND air=? AND control_no=? AND deleted=0 LIMIT 1").bind(rideId, air, lastNo).first();
    if (finished) return false;
  }
  return true;
}

// Location pings from the Traccar Client app (same simple request format as OsmAnd/Traccar: id, lat, lon, timestamp, speed in knots, batt)
async function handleTrack(request, env, ctx, url) {
  const ok = () => json(request, { ok: true });                    // always answer OK so the phone never piles up retries
  const d = await db(env);
  if (!d) return ok();
  const p = new URLSearchParams(url.search);
  if (request.method === "POST") {
    try {
      const text = await request.text();
      if ((request.headers.get("Content-Type") || "").includes("json")) for (const [k, v] of Object.entries(JSON.parse(text))) p.set(k, String(v));
      else for (const [k, v] of new URLSearchParams(text)) p.set(k, v);
    } catch (_) { /* use the query only */ }
  }
  const token = (p.get("id") || p.get("deviceid") || "").trim().toUpperCase();
  const lat = Number(p.get("lat")), lon = Number(p.get("lon"));
  if (!token || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return ok();
  const rider = await d.prepare("SELECT air FROM tracking_codes WHERE token = ? AND active = 1").bind(token).first();
  if (!rider) return ok();
  const ride = await activeRideFor(rider.air, ctx);
  if (!ride) return ok();                                          // not registered for a ride that is on now: nothing is kept
  if (!(await trackingEnabled(d, env, ride.id, rider.air, ctx))) return ok();

  const raw = p.get("timestamp") || "";
  let ts = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * (Number(raw) < 1e12 ? 1000 : 1) : Date.parse(raw);
  const now = Date.now();
  if (!isFinite(ts) || ts > now + 5 * 60e3 || ts < now - 12 * 3600e3) ts = now;
  const speed = Number(p.get("speed")), batt = Number(p.get("batt"));
  const prev = await d.prepare("SELECT km,last_lat,last_lon,last_ts FROM rider_progress WHERE ride_id=? AND air=?").bind(ride.id, rider.air).first();
  let km = prev?.km || 0;
  if (!prev || ts > prev.last_ts) {
    if (prev) {
      const segment = kmBetween(prev.last_lat, prev.last_lon, lat, lon), hours = (ts - prev.last_ts) / 3600e3;
      // Ignore GPS jitter below 20 m and implausible jumps above 100 km/h.
      if (segment >= 0.02 && hours > 0 && segment / hours <= 100) km += segment;
    }
    await d.prepare("INSERT INTO rider_progress (ride_id,air,km,last_lat,last_lon,last_ts,updated) VALUES (?,?,?,?,?,?,?) ON CONFLICT(ride_id,air) DO UPDATE SET km=excluded.km,last_lat=excluded.last_lat,last_lon=excluded.last_lon,last_ts=excluded.last_ts,updated=excluded.updated")
      .bind(ride.id, rider.air, km, lat, lon, ts, now).run();
  }
  await d.prepare("INSERT INTO positions (ride_id, air, ts, lat, lon, speed, batt) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(ride.id, rider.air, ts, lat, lon, isFinite(speed) && p.get("speed") !== null ? speed * 1.852 : null, isFinite(batt) && p.get("batt") !== null ? batt : null).run();
  if (Math.random() < 0.01) ctx.waitUntil(d.batch([
    d.prepare("DELETE FROM positions WHERE ts < ?").bind(now - 30 * 864e5),
    d.prepare("DELETE FROM rider_progress WHERE updated < ?").bind(now - 30 * 864e5)
  ]));   // keep location and distance data for 30 days
  return ok();
}

// ---------- rider history: public Audax results kept per AIR number ----------
// Only runs where the HISTORY_SCAN variable is "true" (staging for now). Stores public result lines only: no passwords, nothing private.
const HISTORY_BATCH = 10;                   // ride pages read per scheduled run (every minute)
const airNorm = a => String(a || "").trim().toUpperCase().replace(/^0+/, "");
const isFinished = r => { const x = String(r || "").trim().toUpperCase(); return !!x && !["DNS", "DNF", "LF", "YTC"].includes(x); };
let histReady = false;
async function historyDb(env) {
  const d = await db(env);
  if (!d) return null;
  if (!histReady) {
    const q = s => d.prepare(s);
    await d.batch([
      q("CREATE TABLE IF NOT EXISTS hist_events (event_id TEXT PRIMARY KEY, date TEXT NOT NULL, distance TEXT, club TEXT, state TEXT NOT NULL DEFAULT 'todo', tries INTEGER NOT NULL DEFAULT 0, riders INTEGER, scanned INTEGER)"),
      q("CREATE TABLE IF NOT EXISTS hist_results (air TEXT NOT NULL, event_id TEXT NOT NULL, name TEXT, date TEXT NOT NULL, distance TEXT, club TEXT, result TEXT, medal TEXT, PRIMARY KEY (air, event_id))"),
      q("CREATE INDEX IF NOT EXISTS idx_hist_air ON hist_results (air, date)"),
      q("CREATE INDEX IF NOT EXISTS idx_hist_event ON hist_results (event_id)"),             // finding one ride's results without reading the whole table
      q("CREATE INDEX IF NOT EXISTS idx_hist_state ON hist_events (state, date)"),            // picking the next rides to read without reading the whole table
      q("CREATE TABLE IF NOT EXISTS hist_riders (air TEXT PRIMARY KEY, name TEXT, rides INTEGER NOT NULL, last TEXT, club TEXT)"),   // one row per rider, so searching never reads every result
      q("CREATE TABLE IF NOT EXISTS hist_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)")
    ]);
    if (!(await d.prepare("SELECT v FROM hist_meta WHERE k='dates_fixed_1'").first())) {         // one-time repair: results saved with a placeholder date (1970) take the ride's calendar date
      await d.prepare("UPDATE hist_results SET date = (SELECT e.date FROM hist_events e WHERE e.event_id = hist_results.event_id) WHERE date < '2010-01-01' AND EXISTS (SELECT 1 FROM hist_events e WHERE e.event_id = hist_results.event_id AND e.date >= '2010-01-01')").run();
      await d.prepare("INSERT OR REPLACE INTO hist_meta (k, v) VALUES ('dates_fixed_1', 1)").run();
    }
    if (!(await d.prepare("SELECT v FROM hist_meta WHERE k='riders_built'").first())) {      // one-time fill from the results already read
      await d.prepare("INSERT OR REPLACE INTO hist_riders (air, name, rides, last, club) SELECT air, max(name), count(*), max(date), max(club) FROM hist_results GROUP BY air").run();
      await d.prepare("INSERT OR REPLACE INTO hist_meta (k, v) VALUES ('riders_built', 1)").run();
    }
    histReady = true;
  }
  return d;
}
// Older seasons: one earlier calendar year per run (newest first) is read from Audax and its rides are queued for the ride-page scan
const HISTORY_MIN_YEAR = 2010;
async function backfillYear(d) {
  const meta = async k => (await d.prepare("SELECT v FROM hist_meta WHERE k=?").bind(k).first())?.v;
  const put = (k, v) => d.prepare("INSERT INTO hist_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v).run();
  let y = await meta("backfill_next");
  if (y === undefined || y === null) y = new Date().getUTCFullYear() - 2;       // the current, previous and next seasons are seeded already
  y = Number(y);
  if (y < HISTORY_MIN_YEAR) return;
  let found = 0;
  try {
    const html = await fetchText(`${SOURCE}/events-ec-${y}`), today = daysAgoISO(0), stmts = [];
    for (const c of parseAllClubs(html, y)) for (const r of c.rides)
      if (r.id && r.date <= today) stmts.push(d.prepare("INSERT OR IGNORE INTO hist_events (event_id, date, distance, club) VALUES (?, ?, ?, ?)").bind(r.id, r.date, r.distance, `${c.city} · ${c.name}`));
    found = stmts.length;
    for (let i = 0; i < stmts.length; i += 80) await d.batch(stmts.slice(i, i + 80));
  } catch (err) {
    const tries = Number(await meta("backfill_tries") || 0) + 1;
    if (tries < 3) { await put("backfill_tries", tries); return; }              // try this year again next minute
    found = -1;                                                                // give up on this year
  }
  await put(`backfill_${y}`, found); await put("backfill_tries", 0); await put("backfill_next", y - 1);
}
// The date on an event page is used unless it is obviously wrong (some pages carry placeholder dates such as 1970); then the calendar date is kept
const rideDate = (pageDate, calendarDate) => {
  if (!pageDate || pageDate < "2010-01-01") return calendarDate;
  const gap = Math.abs(Date.parse(pageDate) - Date.parse(calendarDate)) / 864e5;
  return gap > 60 ? calendarDate : pageDate;
};
async function runHistoryScan(env, ctx) {
  const d = await historyDb(env);
  if (!d) return;
  const now = Date.now(), today = daysAgoISO(0);
  const seeded = (await d.prepare("SELECT v FROM hist_meta WHERE k='seeded'").first())?.v || 0;
  if (now - seeded > 6 * 3600e3) {                                   // list every club's rides that already have a page
    const { data } = await getAllClubs(ctx);
    const stmts = [];
    for (const c of data.clubs) for (const r of c.rides) {
      if (r.id && r.date <= today) stmts.push(d.prepare("INSERT OR IGNORE INTO hist_events (event_id, date, distance, club) VALUES (?, ?, ?, ?)").bind(r.id, r.date, r.distance, `${c.city} · ${c.name}`));
    }
    for (let i = 0; i < stmts.length; i += 80) await d.batch(stmts.slice(i, i + 80));
    await d.prepare("INSERT INTO hist_meta (k, v) VALUES ('seeded', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(now).run();
  }
  await backfillYear(d);
  if (now - ((await d.prepare("SELECT v FROM hist_meta WHERE k='cov_at'").first())?.v || 0) > 3600e3) {     // read counts once an hour instead of on every lookup
    const c = await d.prepare("SELECT (SELECT count(*) FROM hist_events WHERE state='done') done, (SELECT count(*) FROM hist_events WHERE state='todo') todo, (SELECT min(date) FROM hist_events WHERE state='done') since").first();
    const put = (k, v) => d.prepare("INSERT INTO hist_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v);
    await d.batch([put("cov_done", c.done), put("cov_todo", c.todo), put("cov_since", Number((c.since || "").replace(/-/g, "")) || 0), put("cov_at", now)]);
  }
  // D1's free plan allows 100,000 row writes a day for the whole Cloudflare account (the live site included), so reading history keeps to a daily budget
  const dayKey = `w_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`, budget = Number(env.HISTORY_DAILY_WRITES) || 40000;
  let used = (await d.prepare("SELECT v FROM hist_meta WHERE k=?").bind(dayKey).first())?.v || 0;
  if (used >= budget) return;
  const usedAtStart = used, recent = daysAgoISO(3);
  let results = (await d.prepare("SELECT event_id, date, distance, club FROM hist_events WHERE state = 'todo' ORDER BY date DESC LIMIT ?").bind(HISTORY_BATCH).all()).results;
  if (results.length < HISTORY_BATCH) {                               // rides that came back empty are looked at again once a day
    const again = (await d.prepare("SELECT event_id, date, distance, club FROM hist_events WHERE state = 'retry' AND scanned < ? ORDER BY date DESC LIMIT ?").bind(now - 20 * 3600e3, HISTORY_BATCH - results.length).all()).results;
    results = results.concat(again);
  }
  if (results.length < HISTORY_BATCH) {                               // nothing new to read: refresh rides from the last few days (results arrive late)
    const more = (await d.prepare("SELECT event_id, date, distance, club FROM hist_events WHERE state = 'done' AND date >= ? AND scanned < ? ORDER BY date DESC LIMIT ?").bind(recent, now - 6 * 3600e3, HISTORY_BATCH - results.length).all()).results;
    results = results.concat(more);
  }
  for (const e of results) {
    if (used >= budget) break;
    try {
      const ev = await scrapeEvent(e.event_id);
      const stmts = [d.prepare("DELETE FROM hist_results WHERE event_id = ?").bind(e.event_id)];
      for (const r of ev.riders) {
        const air = airNorm(r.air);
        if (air) stmts.push(d.prepare("INSERT OR REPLACE INTO hist_results (air, event_id, name, date, distance, club, result, medal) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(air, e.event_id, rideDate(ev.date, e.date), ev.distance || e.distance, r.club || e.club, r.result || "", r.medal || ""));
      }
      for (const r of ev.riders) {
        const air = airNorm(r.air);
        if (air) stmts.push(d.prepare("INSERT INTO hist_riders (air, name, rides, last, club) VALUES (?, ?, (SELECT count(*) FROM hist_results WHERE air = ?), (SELECT max(date) FROM hist_results WHERE air = ?), ?) ON CONFLICT(air) DO UPDATE SET name = excluded.name, rides = excluded.rides, last = excluded.last, club = excluded.club")
          .bind(air, r.name, air, air, r.club || e.club));
      }
      const noRiders = ev.riders.length === 0 && e.date < daysAgoISO(2);          // a finished ride should have riders: re-check it on later days before believing it is empty
      stmts.push(d.prepare(noRiders ? "UPDATE hist_events SET state = CASE WHEN tries + 1 >= 3 THEN 'empty' ELSE 'retry' END, tries = tries + 1, riders = 0, scanned = ? WHERE event_id = ?" : "UPDATE hist_events SET state = 'done', riders = ?, scanned = ? WHERE event_id = ?")
        .bind(...(noRiders ? [Date.now(), e.event_id] : [ev.riders.length, Date.now(), e.event_id])));
      for (let i = 0; i < stmts.length; i += 80) await d.batch(stmts.slice(i, i + 80));
      used += stmts.length * 3 + 4;                                  // a result row costs about four writes with its indexes
    } catch (err) {
      await d.prepare("UPDATE hist_events SET tries = tries + 1, state = CASE WHEN tries + 1 >= 3 THEN 'skip' ELSE state END, scanned = ? WHERE event_id = ?").bind(Date.now(), e.event_id).run();
    }
  }
  if (used !== usedAtStart) await d.prepare("INSERT INTO hist_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(dayKey, used).run();
}
// Staging helper: shows how one Audax event page is laid out and what the reader makes of it, to find pages it reads wrongly
async function handleProbe(request, id) {
  if (!/^\d{3,6}$/.test(id)) return json(request, { error: "Use /history/probe/<event id>" }, 400);
  const html = await fetchText(`${SOURCE}/event-e-${id}`);
  const ev = await scrapeEvent(id);
  const tables = [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)].map(t => {
    const rows = [...t[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(r => [...r[1].matchAll(/<t([dh])[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(c => `${c[1]}:${clean(c[2]).slice(0, 40)}`));
    return { rows: rows.length, columnsInFirstRows: rows.slice(0, 3).map(r => r.length), sample: rows.slice(0, 4) };
  });
  const text = clean(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " "));
  return json(request, { id, htmlLength: html.length, title: ev.title, date: ev.date, distance: ev.distance, ridersRead: ev.riders.length, tables,
    mentions: { riders: /rider/i.test(text), result: /result/i.test(text), cancelled: /cancel/i.test(text), noRecords: /no (record|rider|data)/i.test(text) },
    scripts: [...html.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/gi)].map(m => m[1]).slice(0, 15),
    ajaxHints: [...html.matchAll(/(\$\.(?:ajax|post|get|getJSON)\([^)]{0,220}\)|fetch\([^)]{0,160}\)|XMLHttpRequest[^;]{0,120}|["'][\w/.-]*\.php[^"']{0,60}["'])/gi)].map(m => m[1].replace(/\s+/g, " ").slice(0, 240)).slice(0, 25),
    fellowRidersHtml: (() => { const i = html.search(/Fellow Riders/i); const j = html.search(/<table/i); return { atFellowRiders: i < 0 ? null : html.slice(i, i + 500).replace(/\s+/g, " "), atTable: j < 0 ? null : html.slice(Math.max(0, j - 400), j + 700).replace(/\s+/g, " ") }; })(),
    pageTextSample: text.slice(0, 700) }, 200, { "Cache-Control": "no-store" });
}
// Audax counts Super Randonneurs per season: before 2025 the "ACP year" runs 1 Nov to 31 Oct (named like 2022-2023); from 2025 it is the calendar year
const seasonOf = date => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  if (y >= 2025) return String(y);
  if (y === 2024 && m >= 11) return "2023-2024";                   // Audax has no 2024-2025 season; the one before 2025 ends with 2024 (assumed, to be confirmed)
  const start = m >= 11 ? y : y - 1;
  return `${start}-${start + 1}`;
};
async function handleHistory(request, env, air, ctx) {
  const d = await historyDb(env);
  if (!d) return json(request, { error: "Database not ready" }, 503);
  if (air === "status") {
    const s = await d.prepare("SELECT state, count(*) n, min(date) first, max(date) last FROM hist_events GROUP BY state").all();
    const t = await d.prepare("SELECT count(*) n, count(DISTINCT air) riders FROM hist_results").first();
    const bf = (await d.prepare("SELECT k, v FROM hist_meta WHERE k LIKE 'backfill_%' AND k NOT IN ('backfill_next','backfill_tries') ORDER BY k DESC").all()).results;
    const next = (await d.prepare("SELECT v FROM hist_meta WHERE k='backfill_next'").first())?.v;
    return json(request, { events: s.results, results: t.n, riders: t.riders, writesToday: (await d.prepare("SELECT v FROM hist_meta WHERE k=?").bind(`w_${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`).first())?.v || 0, dailyBudget: Number(env.HISTORY_DAILY_WRITES) || 40000, olderSeasons: { nextYear: next ?? null, done: next !== undefined && next < HISTORY_MIN_YEAR, ridesFoundByYear: Object.fromEntries(bf.map(x => [x.k.slice(9), x.v])) } }, 200, { "Cache-Control": "no-store" });
  }
  if (air === "report") {                                           // read-only data check: nothing is written
    const one = async (sql) => (await d.prepare(sql).all()).results;
    return json(request, {
      oddDates: await one("SELECT count(*) n, min(date) first FROM hist_results WHERE date < '2010-01-01'"),
      perSeason: await one("SELECT CASE WHEN date >= '2025-01-01' THEN substr(date,1,4) WHEN date >= '2024-11-01' THEN '2023-2024' WHEN substr(date,6,2) >= '11' THEN substr(date,1,4) || '-' || (substr(date,1,4)+1) ELSE (substr(date,1,4)-1) || '-' || substr(date,1,4) END season, count(*) results, count(DISTINCT event_id) rides FROM hist_results GROUP BY season ORDER BY season DESC"),
      emptyByYear: await one("SELECT substr(date,1,4) year, count(*) n FROM hist_events WHERE state='empty' GROUP BY year ORDER BY year DESC"),
      emptyByClub: await one("SELECT club, count(*) n FROM hist_events WHERE state='empty' GROUP BY club ORDER BY n DESC LIMIT 15"),
      emptySample: await one("SELECT event_id, date, distance, club FROM hist_events WHERE state='empty' ORDER BY date DESC LIMIT 25"),
    }, 200, { "Cache-Control": "no-store" });
  }
  if (air === "search") {                                           // type part of a name or AIR number, get a short list of riders
    const q = (new URL(request.url).searchParams.get("q") || "").trim().replace(/[%_\\]/g, "").slice(0, 40);
    if (q.length < 2) return json(request, { riders: [] }, 200, { "Cache-Control": "no-store" });
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 4);
    const where = terms.map(() => "(name LIKE ? OR air LIKE ?)").join(" AND ");
    const args = terms.flatMap(t => [`%${t}%`, `${airNorm(t)}%`]);
    const ck = new Request(`https://cache.sr-brm.internal/hsearch/${encodeURIComponent(q.toLowerCase())}`);
    const hit = await caches.default.match(ck);
    if (hit) return json(request, await hit.json(), 200, { "Cache-Control": "public, max-age=300" });
    const { results } = await d.prepare(`SELECT air, name, rides, last, club FROM hist_riders WHERE ${where} ORDER BY rides DESC, name LIMIT 15`).bind(...args).all();
    const out = { riders: results };
    ctx?.waitUntil?.(caches.default.put(ck, new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } })));
    return json(request, out, 200, { "Cache-Control": "public, max-age=300" });
  }
  const key = airNorm(air);
  if (!/^[A-Z0-9-]{1,12}$/.test(key)) return json(request, { error: "Enter a valid AIR number" }, 400);
  const { results } = await d.prepare("SELECT r.event_id, r.name, r.date, r.distance, r.club, r.result, r.medal, e.club AS organiser FROM hist_results r LEFT JOIN hist_events e ON e.event_id = r.event_id WHERE r.air = ? ORDER BY r.date DESC").bind(key).all();
  const mv = async k => (await d.prepare("SELECT v FROM hist_meta WHERE k=?").bind(k).first())?.v || 0;
  const sinceN = await mv("cov_since"), cover = { done: await mv("cov_done"), todo: await mv("cov_todo"), since: sinceN ? `${String(sinceN).slice(0, 4)}-${String(sinceN).slice(4, 6)}-${String(sinceN).slice(6)}` : null };
  const byDistance = {}, seasons = {};
  let km = 0, finished = 0, medals = 0;
  const counts = { entered: results.length, finished: 0, dns: 0, dnf: 0, pending: 0, other: 0 };
  const rides = results.map(r => {
    const ok = isFinished(r.result), dist = /^fl/i.test(r.distance) ? "Fleche" : r.distance;
    if (ok) {
      finished++; byDistance[dist] = (byDistance[dist] || 0) + 1;
      if (/^\d+$/.test(dist)) km += Number(dist);
      { const yr = (seasons[seasonOf(r.date)] ||= {}); yr[dist] = (yr[dist] || 0) + 1; }
    }
    if (ok && /^y/i.test(r.medal || "")) medals++;                    // Audax writes "Yes" or "No" in the medal column
    const pending = !ok && ["", "DNS"].includes(String(r.result || "").trim().toUpperCase()) && r.date >= daysAgoISO(5);   // results are filled in a few days after a ride
    const res = String(r.result || "").trim().toUpperCase();
    const status = ok ? "finished" : pending ? "pending" : res === "DNS" ? "dns" : res === "DNF" ? "dnf" : "other";      // other: LF, YTC or no result
    counts[status]++;
    return { id: r.event_id, date: r.date, distance: dist, club: r.club, organiser: r.organiser || "", result: r.result, finished: ok, pending, status, medal: ok && /^y/i.test(r.medal || ""), season: seasonOf(r.date) };
  });
  const seasonList = Object.entries(seasons).sort((a, b) => b[0].localeCompare(a[0])).map(([year, counts]) => {
    const srCount = Math.min(...["200", "300", "400", "600"].map(x => counts[x] || 0));      // each full set of 200, 300, 400 and 600 in a year is one Super Randonneur
    return { year, distances: Object.keys(counts), counts, srCount, sr: srCount > 0 };
  });
  return json(request, {
    air: key, name: results[0]?.name || "", found: results.length > 0, ridden: results.length, finished, km, medals, counts,
    superRandonneur: seasonList.reduce((n, x) => n + x.srCount, 0), byDistance, seasons: seasonList, rides,
    coverage: { ridesRead: cover.done, since: cover.since, stillToRead: cover.todo }
  }, 200, { "Cache-Control": "public, max-age=120" });
}

// ---------- club logos: read from each club's page on Audax and served through the Worker ----------
const normKey = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
let clubReady = false;
async function clubDb(env) {
  const d = await historyDb(env);                                   // also creates hist_meta
  if (!d) return null;
  if (!clubReady) {
    await d.prepare("CREATE TABLE IF NOT EXISTS club_info (club_id TEXT PRIMARY KEY, name TEXT NOT NULL, page TEXT, logo TEXT, tries INTEGER NOT NULL DEFAULT 0, scanned INTEGER)").run();
    clubReady = true;
  }
  return d;
}
async function runClubScan(env) {
  const d = await clubDb(env);
  if (!d) return;
  const listed = (await d.prepare("SELECT v FROM hist_meta WHERE k='clubs_listed'").first())?.v || 0;
  if (Date.now() - listed > 7 * 864e5) {                             // the club list changes rarely: read it once a week
    const html = await fetchText(`${SOURCE}/club-list.php`);
    const stmts = [];
    for (const m of html.matchAll(/<a\b[^>]*href=["']([^"']*-c-(\d+))["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const name = clean(m[3]);
      if (name) stmts.push(d.prepare("INSERT OR IGNORE INTO club_info (club_id, name, page) VALUES (?, ?, ?)").bind(m[2], name, new URL(m[1], `${SOURCE}/`).href));
    }
    for (let i = 0; i < stmts.length; i += 80) await d.batch(stmts.slice(i, i + 80));
    if (stmts.length) await d.prepare("INSERT INTO hist_meta (k, v) VALUES ('clubs_listed', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(Date.now()).run();
  }
  const { results } = await d.prepare("SELECT club_id, page FROM club_info WHERE logo IS NULL AND tries < 3 ORDER BY club_id LIMIT 10").all();
  for (const c of results) {
    try {
      const html = await fetchText(c.page);
      const src = (html.match(/src=["']([^"']*clublogo\/[^"']+)["']/i) || [])[1];
      const logo = src ? new URL(src, `${SOURCE}/`).href : "";
      await d.prepare("UPDATE club_info SET logo = ?, scanned = ? WHERE club_id = ?").bind(logo, Date.now(), c.club_id).run();
    } catch (err) {
      await d.prepare("UPDATE club_info SET tries = tries + 1, scanned = ? WHERE club_id = ?").bind(Date.now(), c.club_id).run();
    }
  }
}
async function handleClubLogos(request, env) {
  const d = await clubDb(env);
  if (!d) return json(request, { clubs: [] });
  const { results } = await d.prepare("SELECT club_id, name FROM club_info WHERE logo IS NOT NULL AND logo != ''").all();
  return json(request, { clubs: results.map(r => ({ id: r.club_id, key: normKey(r.name) })) }, 200, { "Cache-Control": "public, max-age=600" });
}
async function handleLogo(request, env, id) {
  const d = await clubDb(env);
  const row = d && /^\d{1,6}$/.test(id || "") ? await d.prepare("SELECT logo FROM club_info WHERE club_id = ?").bind(id).first() : null;
  if (!row || !row.logo || !row.logo.startsWith(`${SOURCE}/clublogo/`)) return json(request, { error: "No logo" }, 404);
  const up = await fetch(row.logo, { headers: { "User-Agent": UA } });
  if (!up.ok) return json(request, { error: "No logo" }, 404);
  return new Response(up.body, { status: 200, headers: { "Content-Type": up.headers.get("Content-Type") || "image/jpeg", "Cache-Control": "public, max-age=604800", ...corsHeaders(request) } });
}

// ---------- router ----------

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    const url = new URL(request.url);
    const [a, b, c] = url.pathname.split("/").filter(Boolean);

    if (!a) {
      return json(request, { service: "SR BRM API", environment: env.STAGING_MODE === "true" ? "staging" : "production", club: CLUB, endpoints: ["/calendar", "/all", "/history/:air", "/ev/:id", "/rt/:id", "/crossings/:id"] });
    }

    try {
      if (a === "track") return await handleTrack(request, env, ctx, url);
      if (a === "team") return await handleTeam(request, env, b, c, ctx);
      if (a === "crossings" && /^\d{3,6}$/.test(b || "")) return await handleCrossings(request, env, b);
      if (request.method !== "GET") return json(request, { error: "Method not allowed" }, 405);
      if (a === "history" && b === "probe" && c && env.HISTORY_SCAN === "true") return await handleProbe(request, c);
      if (a === "history" && env.HISTORY_SCAN === "true" && b) return await handleHistory(request, env, b, ctx);
      if (a === "clubs" && b === "logos" && env.HISTORY_SCAN === "true") return await handleClubLogos(request, env);
      if (a === "logo" && env.HISTORY_SCAN === "true") return await handleLogo(request, env, b);
      if (a === "calendar") {
        const { data, cache } = await getCalendar(ctx);
        if (env.STAGING_MODE === "true") data.rides = [...data.rides.filter(r => r.id !== TEST_RIDE_ID), virtualTestEvent()];
        return json(request, data, 200, { "Cache-Control": "public, max-age=300", "X-Cache": cache });
      }

      if (a === "all" && env.STAGING_MODE === "true" && url.searchParams.get("debug") === "1") {
        const html = await fetchText(CALENDAR_HOME);
        const rows = html.split(/<tr\b[^>]*>/i).slice(1).map(r => r.split(/<t[dh]\b[^>]*>/i).slice(1));
        const pick = rows.map((cells, i) => ({ i, n: cells.length, first: clean(cells[0] || "").slice(0, 60) }));
        const want = rows.map((cells, i) => [cells, i]).filter(([cells]) => /secunderabad|bangalore|ahmedabad/i.test(clean(cells.join(" ")))).slice(0, 4)
          .map(([cells, i]) => ({ i, n: cells.length, cells: cells.slice(0, 4).map(c => c.slice(0, 160)), last: (cells[cells.length - 1] || "").slice(0, 120) }));
        return json(request, { rowCount: rows.length, rows: pick, sample: want }, 200, { "Cache-Control": "no-store" });
      }
      if (a === "all") {
        const { data, cache } = await getAllClubs(ctx);
        return json(request, data, 200, { "Cache-Control": "public, max-age=300", "X-Cache": cache });
      }

      if (env.STAGING_MODE === "true" && a === "ev" && b === TEST_RIDE_ID) return json(request, virtualTestEvent(), 200, { "Cache-Control": "no-store" });
      if (env.STAGING_MODE === "true" && a === "rt" && b === TEST_RIDE_ID) return json(request, virtualTestRoute(), 200, { "Cache-Control": "no-store" });

      let id = null;
      if ((a === "ev" || a === "rt") && /^\d{3,6}$/.test(b || "")) id = b;
      else if ((a === "event" || a === "route") && LEGACY[b]) id = LEGACY[b];   // old style /event/600
      if (id) {
        const isRoute = a === "rt" || a === "route";
        const { data, cache } = await (isRoute ? getRoute(id, ctx) : getEvent(id, ctx));
        return json(request, data, 200, { "Cache-Control": `public, max-age=${isRoute ? ROUTE_TTL : CACHE_TTL}`, "X-Cache": cache });
      }
    } catch (err) {
      return json(request, { error: err.name === "AbortError" ? "Source site timed out" : (err.message || "Could not fetch data from source site") }, 502);
    }

    return json(request, { error: "Not found" }, 404);
  },
  async scheduled(event, env, ctx) {
    if (env.HISTORY_SCAN !== "true") return;
    ctx.waitUntil(runClubScan(env).catch(() => {}));
    ctx.waitUntil(runHistoryScan(env, ctx).catch(() => {}));
  }
};
