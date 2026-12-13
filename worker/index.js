import { stackHandlers, applyTransitions, dueStackReminders, importableStack } from './stacks.js';
const AASA = {
  applinks: {
    details: [{
      appIDs: ['P6M79CDJDY.net.cwenterprises.peptideos'],
      components: [
        { '/': '/', '?': { log: '?*' }, comment: 'vial-label QR deep link (original labels)' },
        { '/': '/l/*', caseSensitive: false, comment: 'short vial-label QR: /L/<SLUG>' },
      ],
    }],
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // iOS Universal Links: vial-label QR scans (/?log=<peptide>) open the native app when installed
    if (url.pathname === '/.well-known/apple-app-site-association') {
      return new Response(JSON.stringify(AASA), { headers: { 'content-type': 'application/json' } });
    }
    // Short vial-label QR (/L/OXYTOCIN): uppercase-only so the QR can use compact alphanumeric
    // mode (bigger modules that survive small, curved vials). Hand off to the ?log= deep link.
    const short = /^\/l\/([a-z0-9]+)\/?$/i.exec(url.pathname);
    if (short) {
      return Response.redirect(url.origin + '/?log=' + short[1].toLowerCase(), 302);
    }
    if (url.pathname.startsWith('/api/')) {
      return handleAPI(request, env, url);
    }
    // Private calendar subscription: /cal/<token>.ics (no auth — the token is the secret)
    const cal = /^\/cal\/([A-Za-z0-9_-]{20,64})\.ics$/.exec(url.pathname);
    if (cal && (request.method === 'GET' || request.method === 'HEAD')) {
      return calendarFeedServe(env, cal[1]);
    }
    const res = await env.ASSETS.fetch(request);
    if (res.headers.get('content-type')?.includes('text/html')) {
      const headers = new Headers(res.headers);
      headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      headers.set('Pragma', 'no-cache');
      headers.set('CDN-Cache-Control', 'no-store');
      headers.set('Surrogate-Control', 'no-store');
      headers.set('Cloudflare-CDN-Cache-Control', 'no-store');
      return new Response(res.body, { status: res.status, headers });
    }
    return res;
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleCron(env));
  }
};

// Function declarations below are hoisted, so they can be handed over here.
const STACKS = stackHandlers({ requireAuth, json, err, applyTransitions });

// Fix 2: module-scope toHex helper
const toHex = (buf) => Array.from(new Uint8Array(buf))
  .map(b => b.toString(16).padStart(2, '0')).join('');

function base64urlEncode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function base64urlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const padding = (4 - padded.length % 4) % 4;
  const base64 = padded + '='.repeat(padding);
  return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const hashBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return `${toHex(salt.buffer)}:${toHex(hashBits)}`;
}

// Fix 1: timing-safe password comparison
async function verifyPassword(password, stored) {
  const [saltHex, expectedHex] = stored.split(':');
  if (!saltHex || !expectedHex) return false;
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map(b => parseInt(b, 16)));
  const keyMaterial = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const hashBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  const actual   = new Uint8Array(hashBits);
  const expected = new Uint8Array(expectedHex.match(/.{2}/g).map(b => parseInt(b, 16)));
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

// Fix 5: delete expired sessions from KV
async function requireAuth(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const session = await env.SESSIONS.get(token, 'json');
  if (!session) return null;
  if (session.expires_at < Date.now()) {
    await env.SESSIONS.delete(token);
    return null;
  }
  return session.user_id;
}

// Fix 3: restricted CORS origin
// Native iOS (Capacitor, iosScheme:'https') origin is https://localhost;
// capacitor://localhost is the fallback custom-scheme origin. Both must be
// allowed so the wrapped app's cross-origin /api/* calls succeed.
const ALLOWED_ORIGINS = ['https://peptideos.cwenterprises.net', 'https://localhost', 'capacitor://localhost', 'http://localhost:8787', 'http://localhost:3000'];

function corsHeaders(origin) {
  if (!ALLOWED_ORIGINS.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Credentials': 'true',
    'Vary': 'Origin'
  };
}

function json(data, status = 200, origin = '') {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}

function err(msg, status = 400, origin = '') {
  return json({ error: msg }, status, origin);
}

async function handleAPI(request, env, url) {
  const origin = request.headers.get('Origin') || '';
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  const path = url.pathname.replace('/api', '');
  const method = request.method;

  if (path === '/auth/register' && method === 'POST') return authRegister(request, env, origin);
  if (path === '/auth/login'    && method === 'POST') return authLogin(request, env, origin);
  if (path === '/auth/logout'   && method === 'POST') return authLogout(request, env, origin);
  if (path === '/auth/forgot'           && method === 'POST') return authForgot(request, env, origin);
  if (path === '/auth/reset'            && method === 'POST') return authReset(request, env, origin);
  if (path === '/auth/change-password'  && method === 'POST') return authChangePassword(request, env, origin);
  if (path === '/account'               && method === 'DELETE') return deleteAccount(request, env, origin);

  // Peptides
  if (path === '/peptides' && method === 'GET')    return peptidesList(request, env, origin);
  if (path === '/peptides' && method === 'POST')   return peptidesAdd(request, env, origin);
  if (path.match(/^\/peptides\/[^/]+$/) && method === 'DELETE') return peptidesDelete(request, env, origin, path);

  // Calendar subscription
  if (path === '/calendar-feed'     && method === 'GET')    return calendarFeedGet(request, env, origin);
  if (path === '/calendar-feed'     && method === 'POST')   return calendarFeedRotate(request, env, origin);
  if (path === '/calendar-feed'     && method === 'DELETE') return calendarFeedDelete(request, env, origin);
  if (path === '/calendar-feed/ics' && method === 'PUT')    return calendarFeedUpload(request, env, origin);

  // Planner
  if (path === '/planner' && method === 'GET')    return plannerList(request, env, origin);
  if (path === '/planner' && method === 'POST')   return plannerAdd(request, env, origin);
  if (path.match(/^\/planner\/[^/]+$/) && method === 'DELETE') return plannerDelete(request, env, origin, path);

  // Stacks (worker/stacks.js)
  if (path === '/stacks' && method === 'GET')  return STACKS.list(request, env, origin, path);
  if (path === '/stacks' && method === 'POST') return STACKS.create(request, env, origin, path);
  if (path.match(/^\/stacks\/[^/]+$/) && method === 'PUT')    return STACKS.update(request, env, origin, path);
  if (path.match(/^\/stacks\/[^/]+$/) && method === 'DELETE') return STACKS.remove(request, env, origin, path);
  if (path.match(/^\/stacks\/[^/]+\/activate$/) && method === 'POST')   return STACKS.activate(request, env, origin, path);
  if (path.match(/^\/stacks\/[^/]+\/deactivate$/) && method === 'POST') return STACKS.deactivate(request, env, origin, path);

  // Vials
  if (path === '/vials' && method === 'GET')    return vialsList(request, env, origin);
  if (path === '/vials' && method === 'POST')   return vialsAdd(request, env, origin);
  if (path.match(/^\/vials\/[^/]+\/reset$/) && method === 'POST') return vialsReset(request, env, origin, path);
  if (path.match(/^\/vials\/[^/]+$/) && method === 'PUT')    return vialsUpdate(request, env, origin, path);
  if (path.match(/^\/vials\/[^/]+$/) && method === 'DELETE') return vialsDelete(request, env, origin, path);

  // Logs
  if (path === '/logs' && method === 'GET')    return logsList(request, env, origin);
  if (path === '/logs' && method === 'POST')   return logsAdd(request, env, origin);
  if (path === '/logs/last' && method === 'DELETE') return logsDeleteLast(request, env, origin);
  if (path.match(/^\/logs\/[^/]+$/) && method === 'PUT')    return logsUpdate(request, env, origin, path);
  if (path.match(/^\/logs\/[^/]+$/) && method === 'DELETE') return logsDeleteById(request, env, origin, path);

  // Settings
  if (path === '/cycles' && method === 'GET')  return cyclesList(request, env, origin);
  if (path === '/cycles' && method === 'POST') return cyclesAdd(request, env, origin);
  if (path.match(/^\/cycles\/[^/]+$/) && method === 'PUT')    return cyclesUpdate(request, env, origin, path);
  if (path.match(/^\/cycles\/[^/]+$/) && method === 'DELETE') return cyclesDelete(request, env, origin, path);
  if (path === '/settings' && method === 'GET') return settingsGet(request, env, origin);
  if (path === '/settings' && method === 'PUT') return settingsPut(request, env, origin);

  // Push
  if (path === '/push/vapid-key' && method === 'GET')    return pushVapidKey(request, env, origin);
  if (path === '/push/subscribe' && method === 'POST')   return pushSubscribe(request, env, origin);
  if (path === '/push/subscribe' && method === 'DELETE') return pushUnsubscribe(request, env, origin);

  // Vendors
  if (path === '/vendors' && method === 'GET')  return vendorsList(request, env, origin);
  if (path === '/vendors' && method === 'POST') return vendorsAdd(request, env, origin);
  if (path.match(/^\/vendors\/[^/]+$/) && method === 'PUT')    return vendorsUpdate(request, env, origin, path);
  if (path.match(/^\/vendors\/[^/]+$/) && method === 'DELETE') return vendorsDelete(request, env, origin, path);

  // Prices
  if (path === '/prices' && method === 'GET')  return pricesList(request, env, origin);
  if (path === '/prices' && method === 'POST') return pricesUpsert(request, env, origin);
  if (path.match(/^\/prices\/[^/]+$/) && method === 'DELETE') return pricesDelete(request, env, origin, path);

  if (path === '/parse-price-file' && method === 'POST') return parsePriceFile(request, env, origin);

  // Orders
  if (path === '/orders' && method === 'GET')  return ordersList(request, env, origin);
  if (path === '/orders' && method === 'POST') return ordersAdd(request, env, origin);
  if (path.match(/^\/orders\/[^/]+$/) && method === 'PUT')    return ordersUpdate(request, env, origin, path);
  if (path.match(/^\/orders\/[^/]+$/) && method === 'DELETE') return ordersDelete(request, env, origin, path);

  if (path === '/peptide-notes' && method === 'GET') return peptideNotesList(request, env, origin);
  if (path === '/peptide-notes' && method === 'PUT') return peptideNotesPut(request, env, origin);

  if (path === '/checkins' && method === 'GET') return checkinsList(request, env, origin);
  if (path === '/checkins' && method === 'PUT') return checkinsPut(request, env, origin);

  if (path === '/export' && method === 'GET')  return exportAll(request, env, origin);
  if (path === '/import' && method === 'POST') return importAll(request, env, origin);

  if (path === '/ai/summary' && method === 'POST') return aiSummary(request, env, origin);

  if (path === '/inventory' && method === 'GET')  return inventoryList(request, env, origin);
  if (path === '/inventory' && method === 'POST') return inventoryAdd(request, env, origin);
  if (path.match(/^\/inventory\/[^/]+$/) && method === 'PUT')    return inventoryUpdate(request, env, origin, path);
  if (path.match(/^\/inventory\/[^/]+$/) && method === 'DELETE') return inventoryDelete(request, env, origin, path);

  return err('Not found', 404, origin);
}

const WORKER_DEFAULT_PEPTIDES = [
  "5-amino-1mq","AICAR","AOD-9604","ARA-290","Adalank","Adamax","BPC-157",
  "Cerebrolysin","CJC-1295","CJC-195/IPA","DSIP","Dihexa","Epithalon",
  "GHK-CU","GhRIP","Glow","Glutathione","HGH","IGF-1 LR3","Ipamorelin","KPV",
  "Kisspeptin","Klow","LL-37","Lipo-C","MOTS-C","NAD+","Oxytocin","PE-22-28",
  "PT-141","Pinealon","Retatrutide","SS-31","SLU-PP-332","Semax","Selank",
  "Sermorelin","TB-500","Tesamorelin","Thymosin Alpha-1","VIP","Wolverine",
  "Testosterone Cypionate","Super Shred","Super Human Blend"
];

async function authRegister(request, env, origin) {
  const { email, password } = await request.json().catch(() => ({}));
  if (!email || !password) return err('email and password required', 400, origin);
  if (password.length < 8) return err('password must be at least 8 characters', 400, origin);

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email.toLowerCase().trim()).first();
  if (existing) return err('email already registered', 400, origin);

  const id = crypto.randomUUID();
  const hash = await hashPassword(password);
  const now = new Date().toISOString();

  const peptideStmts = WORKER_DEFAULT_PEPTIDES.map(name =>
    env.DB.prepare('INSERT INTO peptides (id, user_id, name) VALUES (?, ?, ?)')
      .bind(crypto.randomUUID(), id, name)
  );

  await env.DB.batch([
    env.DB.prepare('INSERT INTO users (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(id, email.toLowerCase().trim(), hash, now),
    ...peptideStmts
  ]);

  const token = crypto.randomUUID();
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  await env.SESSIONS.put(token, JSON.stringify({ user_id: id, expires_at: expiresAt }), {
    expirationTtl: 30 * 24 * 60 * 60
  });

  return json({ token, email: email.toLowerCase().trim() }, 201, origin);
}

async function authLogin(request, env, origin) {
  const { email, password } = await request.json().catch(() => ({}));
  if (!email || !password) return err('email and password required', 400, origin);

  const user = await env.DB.prepare('SELECT id, password_hash FROM users WHERE email = ?')
    .bind(email.toLowerCase().trim()).first();
  if (!user) return err('invalid credentials', 401, origin);

  const valid = await verifyPassword(password, user.password_hash);
  if (!valid) return err('invalid credentials', 401, origin);

  const token = crypto.randomUUID();
  const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
  await env.SESSIONS.put(token, JSON.stringify({ user_id: user.id, expires_at: expiresAt }), {
    expirationTtl: 30 * 24 * 60 * 60
  });

  return json({ token, email: email.toLowerCase().trim() }, 200, origin);
}

async function authLogout(request, env, origin) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (token) await env.SESSIONS.delete(token);
  return json({ ok: true }, 200, origin);
}

async function authForgot(request, env, origin) {
  const { email } = await request.json().catch(() => ({}));
  if (!email) return err('email required', 400, origin);

  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?')
    .bind(email.toLowerCase().trim()).first();

  if (user) {
    const resetToken = crypto.randomUUID();
    await env.SESSIONS.put(
      `reset:${resetToken}`,
      JSON.stringify({ user_id: user.id, email: email.toLowerCase().trim() }),
      { expirationTtl: 15 * 60 }
    );
    // DEV only — log token to console so it can be used in testing
    console.log(`[DEV] Reset token for ${email}: ${resetToken}`);
  }

  // Always return 200 to prevent email enumeration
  return json({ ok: true, message: 'If that email is registered, a reset link has been sent.' }, 200, origin);
}

async function authReset(request, env, origin) {
  const { token, password } = await request.json().catch(() => ({}));
  if (!token || !password) return err('token and password required', 400, origin);
  if (password.length < 8) return err('password must be at least 8 characters', 400, origin);

  const data = await env.SESSIONS.get(`reset:${token}`, 'json');
  if (!data) return err('invalid or expired reset token', 401, origin);

  const hash = await hashPassword(password);
  await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
    .bind(hash, data.user_id).run();

  // One-time use — delete the reset token
  await env.SESSIONS.delete(`reset:${token}`);
  return json({ ok: true }, 200, origin);
}

// ── Peptides ──────────────────────────────────────────────────────────────────

async function peptidesList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT id, name FROM peptides WHERE user_id = ? ORDER BY name'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function peptidesAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { name } = await request.json().catch(() => ({}));
  if (!name?.trim()) return err('name required', 400, origin);
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO peptides (id, user_id, name) VALUES (?, ?, ?)')
    .bind(id, userId, name.trim()).run();
  return json({ id, name: name.trim() }, 201, origin);
}

async function peptidesDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM peptides WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Planner ───────────────────────────────────────────────────────────────────

// ── Calendar subscription ────────────────────────────────────────────────────
const CAL_MAX_BYTES = 512 * 1024;

function newFeedToken() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes); // 32 chars, 192 bits
}

async function calendarFeedGet(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const row = await env.DB.prepare('SELECT token, updated_at, created_at FROM calendar_feeds WHERE user_id = ?').bind(userId).first();
  return json(row ? { enabled: true, token: row.token, updated_at: row.updated_at, created_at: row.created_at } : { enabled: false }, 200, origin);
}

// Create the link, or replace it (old URL stops working immediately). Keeps the last snapshot.
async function calendarFeedRotate(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const token = newFeedToken();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO calendar_feeds (user_id, token, created_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`
  ).bind(userId, token, now).run();
  return json({ enabled: true, token, created_at: now }, 200, origin);
}

async function calendarFeedDelete(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  await env.DB.prepare('DELETE FROM calendar_feeds WHERE user_id = ?').bind(userId).run();
  return json({ enabled: false }, 200, origin);
}

async function calendarFeedUpload(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  const ics = typeof b.ics === 'string' ? b.ics : '';
  if (!ics.startsWith('BEGIN:VCALENDAR') || !ics.trimEnd().endsWith('END:VCALENDAR')) return err('invalid calendar', 400, origin);
  if (new TextEncoder().encode(ics).length > CAL_MAX_BYTES) return err('calendar too large', 413, origin);
  const now = new Date().toISOString();
  const r = await env.DB.prepare('UPDATE calendar_feeds SET ics = ?, updated_at = ? WHERE user_id = ?').bind(ics, now, userId).run();
  if (!r.meta?.changes) return err('calendar link is off', 404, origin);
  return json({ ok: true, updated_at: now }, 200, origin);
}

async function calendarFeedServe(env, token) {
  const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain', 'X-Robots-Tag': 'noindex' } });
  const row = await env.DB.prepare('SELECT ics FROM calendar_feeds WHERE token = ?').bind(token).first();
  if (!row) return notFound();
  const body = row.ics || 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//PeptideOS//Dosing Schedule//EN\r\nX-WR-CALNAME:PeptideOS doses\r\nEND:VCALENDAR\r\n';
  return new Response(body, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'inline; filename="peptideos.ics"',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function plannerList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM planner WHERE user_id = ? ORDER BY day, time'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function plannerAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || b.day == null || !b.route || !b.dose || !b.unit) return err('missing fields', 400, origin);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    'INSERT INTO planner (id, user_id, peptide, day, time, route, dose, unit, note) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(id, userId, b.peptide, b.day, b.time || null, b.route, b.dose, b.unit, b.note || null).run();
  return json({ id, ...b }, 201, origin);
}

async function plannerDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM planner WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Vials ─────────────────────────────────────────────────────────────────────

async function cyclesList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM cycles WHERE user_id = ? ORDER BY start_date ASC'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function cyclesAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.start_date || !b.end_date) return err('peptide, start_date, end_date required', 400, origin);
  // Auto-tracked cycles can be created by two devices/tabs at once — reuse any overlapping cycle
  if (b.auto) {
    const dup = await env.DB.prepare(
      'SELECT * FROM cycles WHERE user_id = ? AND peptide = ? AND NOT (end_date < ? OR start_date > ?)'
    ).bind(userId, b.peptide, b.start_date, b.end_date).first();
    if (dup) return json(dup, 200, origin);
  }
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO cycles (id, user_id, peptide, start_date, end_date, created_at) VALUES (?,?,?,?,?,?)'
  ).bind(id, userId, b.peptide, b.start_date, b.end_date, now).run();
  return json({ id, peptide: b.peptide, start_date: b.start_date, end_date: b.end_date, created_at: now }, 201, origin);
}

async function cyclesUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.start_date || !b.end_date) return err('peptide, start_date, end_date required', 400, origin);
  const r = await env.DB.prepare(
    'UPDATE cycles SET peptide = ?, start_date = ?, end_date = ? WHERE id = ? AND user_id = ?'
  ).bind(b.peptide, b.start_date, b.end_date, id, userId).run();
  if (!r.meta.changes) return err('not found', 404, origin);
  return json({ ok: true }, 200, origin);
}

async function cyclesDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM cycles WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

async function vialsList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM vials WHERE user_id = ? ORDER BY created_at DESC'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function vialsAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.mg || !b.ml) return err('peptide, mg, ml required', 400, origin);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO vials (id, user_id, peptide, mg, ml, solution, created_at) VALUES (?,?,?,?,?,?,?)'
  ).bind(id, userId, b.peptide, b.mg, b.ml, b.solution || null, now).run();
  return json({ id, peptide: b.peptide, mg: b.mg, ml: b.ml, solution: b.solution || null, created_at: now }, 201, origin);
}

async function vialsReset(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/')[2];
  const now = new Date().toISOString();
  // Renew: a freshly reconstituted vial may use a different recipe — optional mg/ml/solution
  // are applied in the same statement so the fill and its recipe can't disagree.
  const b = await request.json().catch(() => ({}));
  const r = (Number(b.mg) > 0 && Number(b.ml) > 0)
    ? await env.DB.prepare('UPDATE vials SET reset_at = ?, mg = ?, ml = ?, solution = ? WHERE id = ? AND user_id = ?')
        .bind(now, Number(b.mg), Number(b.ml), b.solution || null, id, userId).run()
    : await env.DB.prepare('UPDATE vials SET reset_at = ? WHERE id = ? AND user_id = ?')
        .bind(now, id, userId).run();
  if (!r.meta.changes) return err('not found', 404, origin);
  return json({ ok: true, reset_at: now }, 200, origin);
}

async function vialsUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.mg || !b.ml) return err('peptide, mg, ml required', 400, origin);
  const r = await env.DB.prepare('UPDATE vials SET peptide = ?, mg = ?, ml = ?, solution = ? WHERE id = ? AND user_id = ?')
    .bind(b.peptide, b.mg, b.ml, b.solution || null, id, userId).run();
  if (!r.meta.changes) return err('not found', 404, origin);
  return json({ ok: true }, 200, origin);
}

async function vialsDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('UPDATE logs SET vial_id = NULL WHERE vial_id = ? AND user_id = ?')
    .bind(id, userId).run();
  await env.DB.prepare('DELETE FROM vials WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Logs ──────────────────────────────────────────────────────────────────────

async function logsList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM logs WHERE user_id = ? ORDER BY taken_at DESC LIMIT 5000'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function logsAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.route || !b.dose_value || !b.dose_unit || !b.taken_at) return err('missing fields', 400, origin);
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO logs (id, user_id, vial_id, peptide, route, dose_value, dose_unit, dose_mcg, volume_ml, iu, taken_at, notes, site)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(
    id, userId,
    b.vial_id || null, b.peptide, b.route,
    b.dose_value, b.dose_unit,
    b.dose_mcg ?? null, b.volume_ml ?? null, b.iu ?? null,
    b.taken_at, b.notes || null, b.site || null
  ).run();
  return json({ id, ...b }, 201, origin);
}

async function logsDeleteLast(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const last = await env.DB.prepare(
    'SELECT id FROM logs WHERE user_id = ? ORDER BY taken_at DESC LIMIT 1'
  ).bind(userId).first();
  if (!last) return json({ ok: true, deleted: false }, 200, origin);
  await env.DB.prepare('DELETE FROM logs WHERE id = ? AND user_id = ?').bind(last.id, userId).run();
  return json({ ok: true, deleted: true }, 200, origin);
}

// ── Settings ──────────────────────────────────────────────────────────────────

async function settingsGet(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const row = await env.DB.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId).first();
  return json(row || { user_id: userId, week_start: null, cycle_start: null, cycle_end: null, theme: 'system' }, 200, origin);
}

async function settingsPut(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, week_start, cycle_start, cycle_end, theme, dash_order, auto_cycles)
     VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET
       week_start = excluded.week_start,
       cycle_start = excluded.cycle_start,
       cycle_end = excluded.cycle_end,
       theme = excluded.theme,
       dash_order = excluded.dash_order,
       auto_cycles = excluded.auto_cycles`
  ).bind(
    userId,
    b.week_start ?? null, b.cycle_start ?? null, b.cycle_end ?? null,
    b.theme ?? 'system', b.dash_order ?? null, b.auto_cycles ? 1 : 0
  ).run();
  return json({ ok: true }, 200, origin);
}

// ── Push ──────────────────────────────────────────────────────────────────────

async function pushVapidKey(request, env, origin) {
  return json({ publicKey: env.VAPID_PUBLIC_KEY }, 200, origin);
}

async function pushSubscribe(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { endpoint, keys } = await request.json().catch(() => ({}));
  if (!endpoint || !keys?.p256dh || !keys?.auth) return err('invalid subscription', 400, origin);

  const id = crypto.randomUUID();
  const now = new Date().toISOString();

  // Upsert: if endpoint already exists for this user, update it; otherwise insert
  const existing = await env.DB.prepare(
    'SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?'
  ).bind(userId, endpoint).first();

  if (existing) {
    await env.DB.prepare(
      'UPDATE push_subscriptions SET p256dh = ?, auth = ? WHERE id = ?'
    ).bind(keys.p256dh, keys.auth, existing.id).run();
  } else {
    await env.DB.prepare(
      'INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?,?)'
    ).bind(id, userId, endpoint, keys.p256dh, keys.auth, now).run();
  }

  return json({ ok: true }, 201, origin);
}

async function pushUnsubscribe(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { endpoint } = await request.json().catch(() => ({}));
  if (endpoint) {
    await env.DB.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?')
      .bind(userId, endpoint).run();
  }
  return json({ ok: true }, 200, origin);
}

// ── Account Management ────────────────────────────────────────────────────────

async function authChangePassword(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { current_password, password } = await request.json().catch(() => ({}));
  if (!current_password) return err('current_password required', 400, origin);
  if (!password || password.length < 8) return err('password must be at least 8 characters', 400, origin);

  const user = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(userId).first();
  if (!user) return err('user not found', 404, origin);

  const valid = await verifyPassword(current_password, user.password_hash);
  if (!valid) return err('current password is incorrect', 401, origin);

  const hash = await hashPassword(password);
  await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(hash, userId).run();
  return json({ ok: true }, 200, origin);
}

async function deleteAccount(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Vendors ───────────────────────────────────────────────────────────────────

async function vendorsList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM vendors WHERE user_id = ? ORDER BY name'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function vendorsAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.name?.trim()) return err('name required', 400, origin);
  const rating = Number(b.rating) || 3;
  if (rating < 1 || rating > 5) return err('rating must be 1–5', 400, origin);
  const trust = ['verified','unverified','caution'].includes(b.trust) ? b.trust : 'unverified';
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO vendors (id, user_id, name, url, rating, trust, notes, favorite, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(id, userId, b.name.trim(), b.url || null, rating, trust, b.notes || null, b.favorite ? 1 : 0, now).run();
  return json({ id, name: b.name.trim(), url: b.url || null, rating, trust, notes: b.notes || null, created_at: now }, 201, origin);
}

async function vendorsUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const existing = await env.DB.prepare('SELECT id FROM vendors WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!existing) return err('not found', 404, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.name?.trim()) return err('name required', 400, origin);
  const rating = Number(b.rating) || 3;
  if (rating < 1 || rating > 5) return err('rating must be 1–5', 400, origin);
  const trust = ['verified','unverified','caution'].includes(b.trust) ? b.trust : 'unverified';
  await env.DB.prepare(
    'UPDATE vendors SET name=?, url=?, rating=?, trust=?, notes=?, favorite=? WHERE id=? AND user_id=?'
  ).bind(b.name.trim(), b.url || null, rating, trust, b.notes || null, b.favorite ? 1 : 0, id, userId).run();
  return json({ ok: true }, 200, origin);
}

async function vendorsDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM vendors WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Prices ────────────────────────────────────────────────────────────────────

async function pricesList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM prices WHERE user_id = ? ORDER BY peptide, price_per_mg'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function pricesUpsert(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.vendor_id || !b.peptide?.trim() || !b.price_per_mg) return err('vendor_id, peptide, price_per_mg required', 400, origin);
  const price = Number(b.price_per_mg);
  if (!Number.isFinite(price) || price <= 0) return err('price_per_mg must be a positive number', 400, origin);
  const vendor = await env.DB.prepare('SELECT id FROM vendors WHERE id = ? AND user_id = ?').bind(b.vendor_id, userId).first();
  if (!vendor) return err('vendor not found', 404, origin);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO prices (id, user_id, vendor_id, peptide, price_per_mg, updated_at)
     VALUES (?,?,?,?,?,?)
     ON CONFLICT(user_id, vendor_id, peptide) DO UPDATE SET price_per_mg=excluded.price_per_mg, updated_at=excluded.updated_at`
  ).bind(id, userId, b.vendor_id, b.peptide.trim(), price, now).run();
  return json({ ok: true }, 201, origin);
}

async function pricesDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM prices WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── AI Price File Import ──────────────────────────────────────────────────────

async function parsePriceFile(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);

  if (!env.ANTHROPIC_API_KEY) return err('AI parsing not configured', 503, origin);

  const contentType = request.headers.get('Content-Type') || '';
  if (!contentType.includes('multipart/form-data')) {
    return err('Content-Type must be multipart/form-data', 400, origin);
  }

  const formData = await request.formData().catch(() => null);
  if (!formData) return err('invalid form data', 400, origin);
  const file = formData.get('file');
  if (!file) return err('file field required', 400, origin);

  const bytes = await file.arrayBuffer();
  const fileBase64 = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const mediaType = file.type || 'application/octet-stream';

  const visionTypes = ['image/jpeg','image/png','image/gif','image/webp','application/pdf'];
  const isVision = visionTypes.includes(mediaType);

  const prompt = `Extract peptide vendor pricing data from this document.
Return ONLY a JSON object with this exact shape:
{"vendors":[{"name":"string","url":"string or null"}],"prices":[{"vendor_name":"string","peptide":"string","price_per_mg":number}]}
For price_per_mg: if you see price per vial, divide by vial mg to get price per mg.
If you cannot determine price per mg, omit that price entry.
Normalize peptide names to title case. Return valid JSON only, no explanation.`;

  const messageContent = isVision
    ? [{ type: 'image', source: { type: 'base64', media_type: mediaType, data: fileBase64 } }, { type: 'text', text: prompt }]
    : [{ type: 'text', text: `${prompt}\n\nFile content (base64-decoded text):\n${atob(fileBase64).substring(0, 8000)}` }];

  const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1024,
      messages: [{ role: 'user', content: messageContent }]
    })
  });

  if (!claudeRes.ok) {
    const errText = await claudeRes.text().catch(() => '');
    console.error('Claude API error:', claudeRes.status, errText);
    return err('AI parsing failed', 422, origin);
  }

  const claudeData = await claudeRes.json().catch(() => null);
  const rawText = claudeData?.content?.[0]?.text || '';

  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return err('Could not parse file', 422, origin);

  let parsed;
  try {
    parsed = JSON.parse(jsonMatch[0]);
  } catch {
    return err('Could not parse file', 422, origin);
  }

  const vendors = Array.isArray(parsed.vendors) ? parsed.vendors : [];
  const prices  = Array.isArray(parsed.prices)  ? parsed.prices  : [];

  return json({ vendors, prices }, 200, origin);
}

async function logsUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const b = await request.json().catch(() => ({}));
  if (!b.peptide || !b.route || !b.dose_value || !b.dose_unit || !b.taken_at) return err('missing fields', 400, origin);
  const r = await env.DB.prepare(
    `UPDATE logs SET vial_id = ?, peptide = ?, route = ?, dose_value = ?, dose_unit = ?,
       dose_mcg = ?, volume_ml = ?, iu = ?, taken_at = ?, notes = ?, site = ?
     WHERE id = ? AND user_id = ?`
  ).bind(
    b.vial_id || null, b.peptide, b.route, b.dose_value, b.dose_unit,
    b.dose_mcg ?? null, b.volume_ml ?? null, b.iu ?? null, b.taken_at, b.notes || null,
    b.site || null,
    id, userId
  ).run();
  if (!r.meta.changes) return err('not found', 404, origin);
  return json({ ok: true }, 200, origin);
}

async function logsDeleteById(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM logs WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

async function ordersList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function ordersAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.vendor_name?.trim()) return err('vendor_name required', 400, origin);
  let items = '[]';
  if (b.items) {
    try { const parsed = JSON.parse(b.items); if (!Array.isArray(parsed)) throw new Error(); items = b.items; }
    catch { return err('items must be a JSON array string', 400, origin); }
  }
  const id  = crypto.randomUUID();
  const now = new Date().toISOString();
  const status = ['Ordered','Processing','Shipped','In Transit','Delivered','Stored','Used','Cancelled']
    .includes(b.status) ? b.status : 'Ordered';
  await env.DB.prepare(
    `INSERT INTO orders (id, user_id, vendor_id, vendor_name, status, ordered_at, items, notes, tracking, total_cost, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(id, userId, b.vendor_id || null, b.vendor_name.trim(), status,
    b.ordered_at || null, items, b.notes || null, b.tracking || null,
    b.total_cost ? Number(b.total_cost) : null, now).run();
  return json({ id }, 201, origin);
}

async function ordersUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const existing = await env.DB.prepare('SELECT id FROM orders WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!existing) return err('not found', 404, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.vendor_name?.trim()) return err('vendor_name required', 400, origin);
  let items = '[]';
  if (b.items) {
    try { const parsed = JSON.parse(b.items); if (!Array.isArray(parsed)) throw new Error(); items = b.items; }
    catch { return err('items must be a JSON array string', 400, origin); }
  }
  const status = ['Ordered','Processing','Shipped','In Transit','Delivered','Stored','Used','Cancelled']
    .includes(b.status) ? b.status : 'Ordered';
  await env.DB.prepare(
    `UPDATE orders SET vendor_id=?, vendor_name=?, status=?, ordered_at=?, items=?, notes=?, tracking=?, total_cost=?
     WHERE id=? AND user_id=?`
  ).bind(b.vendor_id || null, b.vendor_name.trim(), status,
    b.ordered_at || null, items, b.notes || null, b.tracking || null,
    b.total_cost ? Number(b.total_cost) : null, id, userId).run();
  return json({ ok: true }, 200, origin);
}

async function ordersDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM orders WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Inventory ─────────────────────────────────────────────────────────────────

const INVENTORY_CATEGORIES = ['Peptide','Syringes','Needles','Bacteriostatic Water','Alcohol Wipes','Nasal Spray Bottle','Other'];

async function inventoryList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT * FROM inventory WHERE user_id = ? ORDER BY category, name'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function inventoryAdd(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.name?.trim()) return err('name required', 400, origin);
  const id  = crypto.randomUUID();
  const now = new Date().toISOString();
  const category = INVENTORY_CATEGORIES.includes(b.category) ? b.category : 'Other';
  await env.DB.prepare(
    `INSERT INTO inventory (id, user_id, name, category, size, qty, reorder_at, notes, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).bind(id, userId, b.name.trim(), category, b.size?.trim() || null,
    Number(b.qty) || 0, b.reorder_at != null && b.reorder_at !== '' ? Number(b.reorder_at) : null,
    b.notes || null, now, now).run();
  return json({ id }, 201, origin);
}

async function inventoryUpdate(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  const existing = await env.DB.prepare('SELECT id FROM inventory WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!existing) return err('not found', 404, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.name?.trim()) return err('name required', 400, origin);
  const category = INVENTORY_CATEGORIES.includes(b.category) ? b.category : 'Other';
  await env.DB.prepare(
    `UPDATE inventory SET name=?, category=?, size=?, qty=?, reorder_at=?, notes=?, updated_at=?
     WHERE id=? AND user_id=?`
  ).bind(b.name.trim(), category, b.size?.trim() || null,
    Number(b.qty) || 0, b.reorder_at != null && b.reorder_at !== '' ? Number(b.reorder_at) : null,
    b.notes || null, new Date().toISOString(), id, userId).run();
  return json({ ok: true }, 200, origin);
}

async function inventoryDelete(request, env, origin, path) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const id = path.split('/').pop();
  await env.DB.prepare('DELETE FROM inventory WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, origin);
}

// ── Peptide notes ─────────────────────────────────────────────────────────────

async function peptideNotesList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT peptide, notes, updated_at FROM peptide_notes WHERE user_id = ?'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function peptideNotesPut(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!b.peptide?.trim()) return err('peptide required', 400, origin);
  const notes = (b.notes || '').trim();
  if (!notes) {
    await env.DB.prepare('DELETE FROM peptide_notes WHERE user_id = ? AND peptide = ?')
      .bind(userId, b.peptide.trim()).run();
    return json({ ok: true, deleted: true }, 200, origin);
  }
  await env.DB.prepare(
    `INSERT INTO peptide_notes (user_id, peptide, notes, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(user_id, peptide) DO UPDATE SET notes = excluded.notes, updated_at = excluded.updated_at`
  ).bind(userId, b.peptide.trim(), notes, new Date().toISOString()).run();
  return json({ ok: true }, 200, origin);
}

// ── Daily check-ins ───────────────────────────────────────────────────────────

async function checkinsList(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const { results } = await env.DB.prepare(
    'SELECT date, weight, energy, sleep, notes FROM checkins WHERE user_id = ? ORDER BY date DESC LIMIT 400'
  ).bind(userId).all();
  return json(results, 200, origin);
}

async function checkinsPut(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => ({}));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date || '')) return err('date (YYYY-MM-DD) required', 400, origin);
  const clamp = (v, lo, hi) => v == null || v === '' ? null : Math.max(lo, Math.min(hi, Number(v)));
  await env.DB.prepare(
    `INSERT INTO checkins (user_id, date, weight, energy, sleep, notes, updated_at) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT(user_id, date) DO UPDATE SET weight = excluded.weight, energy = excluded.energy,
       sleep = excluded.sleep, notes = excluded.notes, updated_at = excluded.updated_at`
  ).bind(userId, b.date, b.weight != null && b.weight !== '' ? Number(b.weight) : null,
    clamp(b.energy, 1, 5), clamp(b.sleep, 1, 5), b.notes || null, new Date().toISOString()).run();
  return json({ ok: true }, 200, origin);
}

// ── Full-account export / import ──────────────────────────────────────────────

const EXPORT_TABLES = ['peptides','planner','vials','logs','cycles','stacks','vendors','prices','orders','inventory','peptide_notes','checkins','user_settings'];

async function exportAll(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const out = { exported_at: new Date().toISOString(), version: 1 };
  for (const t of EXPORT_TABLES) {
    const { results } = await env.DB.prepare(`SELECT * FROM ${t} WHERE user_id = ?`).bind(userId).all();
    out[t] = results.map(r => { const { user_id, ...rest } = r; return rest; });
  }
  return json(out, 200, origin);
}

async function importAll(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  const b = await request.json().catch(() => null);
  if (!b || b.version !== 1) return err('invalid backup file (expected version 1)', 400, origin);
  let restored = 0;
  for (const t of EXPORT_TABLES) {
    const rows = Array.isArray(b[t]) ? b[t] : [];
    for (const row of rows) {
      if (t === 'stacks' && !importableStack(row)) continue; // malformed stack would break the cron/UI
      const cols = Object.keys(row).filter(k => k !== 'user_id');
      if (!cols.length) continue;
      // INSERT OR REPLACE keyed on original ids/PKs — importing your own backup
      // twice is idempotent; ids never cross users because user_id is ours.
      await env.DB.prepare(
        `INSERT OR REPLACE INTO ${t} (user_id, ${cols.join(',')}) VALUES (?${',?'.repeat(cols.length)})`
      ).bind(userId, ...cols.map(c => row[c] ?? null)).run();
      restored++;
    }
  }
  return json({ ok: true, restored }, 200, origin);
}

// ── AI weekly summary ─────────────────────────────────────────────────────────

async function aiSummary(request, env, origin) {
  const userId = await requireAuth(request, env);
  if (!userId) return err('unauthorized', 401, origin);
  if (!env.ANTHROPIC_API_KEY) return err('AI not configured', 503, origin);

  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const [logs, checkins, cycles, inv] = await Promise.all([
    env.DB.prepare('SELECT peptide, route, dose_value, dose_unit, taken_at, site FROM logs WHERE user_id = ? AND taken_at >= ? ORDER BY taken_at').bind(userId, since).all(),
    env.DB.prepare('SELECT date, weight, energy, sleep, notes FROM checkins WHERE user_id = ? AND date >= ? ORDER BY date').bind(userId, since.slice(0, 10)).all(),
    env.DB.prepare('SELECT peptide, start_date, end_date FROM cycles WHERE user_id = ?').bind(userId).all(),
    env.DB.prepare('SELECT name, qty, reorder_at FROM inventory WHERE user_id = ? AND category = ?').bind(userId, 'Peptide').all()
  ]);

  const prompt = `You are a concise research-tracking assistant inside PeptideOS. Using ONLY the data below, write a short weekly summary for the user (4-6 sentences, plain text, no headers). Cover: dosing consistency, site rotation quality, cycle status, any check-in trends (weight/energy/sleep), and low stock. Be specific with numbers. End with one actionable suggestion. Never give medical advice — frame as research tracking observations.

DOSES (last 14d): ${JSON.stringify(logs.results).slice(0, 4000)}
CHECKINS: ${JSON.stringify(checkins.results).slice(0, 2000)}
CYCLES: ${JSON.stringify(cycles.results).slice(0, 1000)}
PEPTIDE STOCK: ${JSON.stringify(inv.results).slice(0, 1000)}
TODAY: ${new Date().toISOString().slice(0, 10)}`;

  const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 500,
      messages: [{ role: 'user', content: prompt }] })
  });
  if (!claudeRes.ok) return err('AI summary failed', 422, origin);
  const data = await claudeRes.json().catch(() => null);
  const text = data?.content?.[0]?.text?.trim();
  if (!text) return err('AI summary failed', 422, origin);
  return json({ summary: text, generated_at: new Date().toISOString() }, 200, origin);
}

// ── Cron ──────────────────────────────────────────────────────────────────────

async function handleCron(env) {
  const now = new Date();
  // Stacks first: a stack starting today must have its planner rows before reminders go out.
  try { await applyTransitions(env, { now }); } catch (e) { console.error('stack transitions failed', e); }
  const todayDate = now.toISOString().slice(0, 10);
  const dayOfWeek = now.getUTCDay();

  // 10-minute window centered on now
  const windowStart = new Date(now.getTime() - 5 * 60 * 1000);
  const windowEnd   = new Date(now.getTime() + 5 * 60 * 1000);
  const pad2 = (n) => String(n).padStart(2, '0');
  const toHHMM = (d) => `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
  const wsHHMM = toHHMM(windowStart);
  const weHHMM = toHHMM(windowEnd);

  const { results: dueItems } = await env.DB.prepare(
    `SELECT p.id, p.user_id, p.peptide, p.dose, p.unit, p.time
     FROM planner p
     WHERE p.stack_id IS NULL AND p.day = ? AND p.time >= ? AND p.time <= ?`
  ).bind(dayOfWeek, wsHHMM, weHHMM).all();
  // Stack rows: local wall-clock times, matched in each stack's own zone.
  let stackDue = [];
  try { stackDue = await dueStackReminders(env, now); } catch (e) { console.error('stack reminders failed', e); }

  for (const item of [...dueItems.map(i => ({ ...i, sentDate: todayDate })), ...stackDue]) {
    // Deduplication check
    const alreadySent = await env.DB.prepare(
      'SELECT id FROM notifications_sent WHERE user_id = ? AND planner_id = ? AND sent_date = ?'
    ).bind(item.user_id, item.id, item.sentDate).first();
    if (alreadySent) continue;

    const { results: subs } = await env.DB.prepare(
      'SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?'
    ).bind(item.user_id).all();

    const payload = JSON.stringify({
      title: 'PeptideOS Reminder',
      body: `Time to take ${item.peptide} — ${item.dose} ${item.unit}`,
      icon: '/mini.svg'
    });

    for (const sub of subs) {
      try {
        await sendWebPush(env, sub.endpoint, sub.p256dh, sub.auth, payload);
      } catch (e) {
        console.error('Push failed:', e.message);
      }
    }

    // Record as sent (INSERT OR IGNORE handles race conditions)
    await env.DB.prepare(
      'INSERT OR IGNORE INTO notifications_sent (id, user_id, planner_id, sent_date) VALUES (?,?,?,?)'
    ).bind(crypto.randomUUID(), item.user_id, item.id, item.sentDate).run();
  }
}

// ── Web Push (RFC 8291 / RFC 8292) ────────────────────────────────────────────

async function sendWebPush(env, endpoint, p256dhB64url, authB64url, payload) {
  // --- VAPID JWT ---
  const privKeyBytes = base64urlDecode(env.VAPID_PRIVATE_KEY);
  const vapidPrivKey = await crypto.subtle.importKey(
    'raw', privKeyBytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false, ['sign']
  );

  const audience = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  const header  = base64urlEncode(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims  = base64urlEncode(new TextEncoder().encode(JSON.stringify({ aud: audience, exp: now + 43200, sub: env.VAPID_SUBJECT })));
  const sigInput = new TextEncoder().encode(`${header}.${claims}`);
  const sigBytes = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapidPrivKey, sigInput);
  const jwt = `${header}.${claims}.${base64urlEncode(new Uint8Array(sigBytes))}`;

  // --- ECDH key exchange ---
  const serverPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const serverPubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', serverPair.publicKey));

  const clientPubRaw = base64urlDecode(p256dhB64url);
  const clientPubKey = await crypto.subtle.importKey('raw', clientPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);

  const sharedBits = await crypto.subtle.deriveBits({ name: 'ECDH', public: clientPubKey }, serverPair.privateKey, 256);

  const authBytes = base64urlDecode(authB64url);
  const salt = crypto.getRandomValues(new Uint8Array(16));

  // HKDF extraction + expansion (RFC 8291)
  const hkdfBase = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveBits']);

  const authInfo = new TextEncoder().encode('Content-Encoding: auth\0');
  const prkBits  = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: authBytes, info: authInfo }, hkdfBase, 256);
  const prk      = await crypto.subtle.importKey('raw', prkBits, 'HKDF', false, ['deriveBits']);

  function buildInfo(type) {
    const label = new TextEncoder().encode(`Content-Encoding: ${type}\0`);
    const buf = new Uint8Array(label.length + 2 + clientPubRaw.length + 2 + serverPubRaw.length);
    let off = 0;
    buf.set(label, off); off += label.length;
    const cv = new DataView(new ArrayBuffer(2)); cv.setUint16(0, clientPubRaw.length);
    buf.set(new Uint8Array(cv.buffer), off); off += 2;
    buf.set(clientPubRaw, off); off += clientPubRaw.length;
    const sv = new DataView(new ArrayBuffer(2)); sv.setUint16(0, serverPubRaw.length);
    buf.set(new Uint8Array(sv.buffer), off); off += 2;
    buf.set(serverPubRaw, off);
    return buf;
  }

  const cekBits   = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: buildInfo('aesgcm') }, prk, 128);
  const nonceBits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: buildInfo('nonce') }, prk, 96);

  const cek = await crypto.subtle.importKey('raw', cekBits, 'AES-GCM', false, ['encrypt']);
  const plaintext = new TextEncoder().encode(payload);
  const padded = new Uint8Array(plaintext.length + 2);
  padded.set(plaintext, 2); // 2-byte zero padding prefix

  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonceBits, tagLength: 128 }, cek, padded);

  // Build Encrypted Content-Coding body (RFC 8188 aesgcm)
  const rs = new DataView(new ArrayBuffer(4)); rs.setUint32(0, 4096);
  const body = new Uint8Array(16 + 4 + 1 + serverPubRaw.length + ciphertext.byteLength);
  let off = 0;
  body.set(salt, off); off += 16;
  body.set(new Uint8Array(rs.buffer), off); off += 4;
  body[off++] = serverPubRaw.length;
  body.set(serverPubRaw, off); off += serverPubRaw.length;
  body.set(new Uint8Array(ciphertext), off);

  const saltB64 = base64urlEncode(salt);
  const dhB64   = base64urlEncode(serverPubRaw);

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type':     'application/octet-stream',
      'Content-Encoding': 'aesgcm',
      'Encryption':       `salt=${saltB64}`,
      'Crypto-Key':       `dh=${dhB64};vapid t=${jwt},k=${env.VAPID_PUBLIC_KEY}`,
      'TTL':              '86400',
      'Authorization':    `vapid t=${jwt},k=${env.VAPID_PUBLIC_KEY}`,
    },
    body
  });

  if (!res.ok && res.status !== 201) {
    const text = await res.text().catch(() => '');
    throw new Error(`Push HTTP ${res.status}: ${text}`);
  }
}
