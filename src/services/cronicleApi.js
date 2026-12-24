'use strict';
/**
 * Cronicle upstream client (Cronicle v0.9.x master server API, /api/app/*). READ ONLY: a fixed allow-list of read actions sent with GET, plus ONE write-capability probe set (see probe()).
 *
 * ENV (operator only, never taken from a tool call):
 *   CRONICLE_URL                base URL, e.g. http://127.0.0.1:3012
 *   CRONICLE_API_KEY            a Cronicle API KEY with NO privileges (read only). Sent only in the X-API-Key header; memory only; never returned, logged or put into an error text.
 *   CRONICLE_HIDDEN_CATEGORIES  optional, comma separated category ids or titles: their events and jobs are not shown
 *   CRONICLE_HIDDEN_EVENTS      optional, comma separated event ids or titles: not shown (their jobs neither)
 *
 * WHY THE ALLOW-LIST IS THE SAFETY NET: Cronicle accepts EVERY action with GET as well, so `GET /api/app/run_event/v1?id=...` RUNS a shell job. Only read actions can ever be requested here:
 * status, get_schedule, get_event, get_categories, get_plugins, get_active_jobs, get_job_status, get_job_log, get_history, get_event_history, get_master_state. Nothing here runs, aborts, enables, disables, edits or deletes an event or job.
 * KEY CHECK (fail closed): Cronicle has no "who am I" for an API key, so a key that can write is found with harmless probes: run_event / update_event / delete_event / abort_job / update_job with an id that does not exist (abort_jobs is NOT probed: unknown criteria might match every running job).
 * Cronicle checks the privilege BEFORE it looks the id up: a read-only key answers "does not have the required privileges", a write-capable one answers "Failed to locate ...". Any other answer = refused. (create_events and state_update cannot be probed without side effects.)
 * ISOLATION: Cronicle filters events, jobs and history by the key's category / server-group limits (verified live: other category -> a privilege error, here "not found"). Cronicle answers HTTP 200 with {code:'api'...} for errors; mapped here.
 * REDACTION: event params (the shell script!), web hook URLs, notification e-mail addresses and job logs can hold secrets. Scripts and logs go through scrub() (URLs cut to host, token / key / password pairs and Bearer values blanked) and are capped;
 * web hooks are shown as host only, e-mail addresses only as a count. get_master_state is NOT returned (its cursors list every event id, hidden ones too); only the scheduler flag is used.
 * Redirects are never followed; answers are size-capped; timeouts everywhere.
 */
const fetch = require('node-fetch');
const crypto = require('crypto');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 4 * 1024 * 1024;
const fail = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const bad = (m) => fail(m, 'validation_error', 422);
const notFound = () => fail('Not found', 'not_found', 404);

const v = {
  id(val, k = 'id') { if (typeof val !== 'string' || !/^\w{1,64}$/.test(val)) throw bad(`${k} must be an id as the list tools return it (letters, digits, _)`); return val; },
  text(val, k, max = 100, min = 1) {
    if (typeof val !== 'string' || val.length < min || val.length > max) throw bad(`${k} must be a string of ${min} to ${max} characters`);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(val)) throw bad(`${k} contains control characters`); // eslint-disable-line no-control-regex
    return val;
  },
  int(val, k, min, max) { const n = typeof val === 'string' && /^-?\d{1,9}$/.test(val) ? Number(val) : val; if (!Number.isInteger(n) || n < min || n > max) throw bad(`${k} must be an integer ${min}..${max}`); return n; },
  oneOf(val, k, list) { if (!list.includes(val)) throw bad(`${k} must be one of ${list.join(', ')}`); return val; },
};
const arr = (x) => (Array.isArray(x) ? x : x === undefined || x === null ? [] : [x]);
const cap = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s);
const lc = (s) => String(s === undefined || s === null ? '' : s).toLowerCase();
const clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === null || o[k] === '' || (Array.isArray(o[k]) && !o[k].length)) delete o[k]; return o; };
const hostOnly = (s) => { try { const u = new URL(String(s)); return `${u.protocol}//${u.host}/[redacted]`; } catch (_e) { return '[redacted]'; } };
/** text that may carry a URL / token / password: URLs -> scheme://host/[redacted], key=value secrets and Bearer values blanked. */
const scrub = (s, max = 500) => {
  let t = String(s === undefined || s === null ? '' : s);
  t = t.replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s"'<>\\]+/gi, (m) => hostOnly(m));
  t = t.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]');
  t = t.replace(/\b([\w-]*(?:token|key|secret|passw(?:or)?d|pwd|auth|credential|signature|sig)[\w-]*)\s*[=:]\s*[^\s&"',;]+/gi, '$1=[redacted]');
  t = t.replace(/\b(?:sk|pk|ghp|gho|xox[a-z]|AKIA)[-_A-Za-z0-9]{12,}/g, '[redacted]');
  return cap(t, max);
};
const secs = (s) => (typeof s === 'number' && Number.isFinite(s) ? Math.round(s * 10) / 10 : undefined);
const iso = (epoch) => (typeof epoch === 'number' && epoch > 0 ? new Date(epoch * 1000).toISOString() : undefined);

function createClient(env = process.env) {
  let probed = false;
  const list = (s) => new Set(String(s || '').split(',').map((x) => lc(x.trim())).filter(Boolean));
  const cfg = () => ({ base: String(env.CRONICLE_URL || '').replace(/\/+$/, ''), key: env.CRONICLE_API_KEY || '', hiddenCategories: list(env.CRONICLE_HIDDEN_CATEGORIES), hiddenEvents: list(env.CRONICLE_HIDDEN_EVENTS) });
  const READ = ['ping', 'status', 'get_schedule', 'get_event', 'get_categories', 'get_plugins', 'get_active_jobs', 'get_job_status', 'get_job_log', 'get_history', 'get_event_history', 'get_master_state'];
  const PROBES = ['run_event', 'update_event', 'delete_event', 'abort_job', 'update_job'];
  async function send(method, action, query, body) {
    const c = cfg(); if (!c.base) throw fail('CRONICLE_URL is not configured', 'config_error', 500);
    if (!c.key) throw fail('CRONICLE_API_KEY is not configured', 'config_error', 500);
    const q = new URLSearchParams(); for (const [k, val] of Object.entries(query || {})) q.append(k, String(val));
    const parsed = new URL(`${c.base}/api/app/${action}/v1${q.toString() ? `?${q}` : ''}`); const baseUrl = new URL(c.base);
    if (parsed.origin !== baseUrl.origin || parsed.pathname !== `${baseUrl.pathname.replace(/\/+$/, '')}/api/app/${action}/v1`) throw bad('refused: the request path would leave the intended API endpoint');
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS); let res;
    const headers = { accept: 'application/json', 'x-api-key': c.key, ...(body ? { 'content-type': 'application/json' } : {}) };
    try { res = await fetch(parsed.toString(), { method, redirect: 'manual', signal: ctl.signal, headers, body: body ? JSON.stringify(body) : undefined }); } catch (e) { clearTimeout(timer); throw fail(e.name === 'AbortError' ? 'Cronicle did not answer in time' : 'Cronicle is not reachable', 'cronicle_unreachable', 502); }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) throw fail(`Cronicle answered a redirect (${res.status})`, 'cronicle_error', 502);
      const chunks = []; let n = 0; let over = false;
      await new Promise((resolve, reject) => {
        res.body.on('data', (d) => { if (over) return; if (n + d.length > MAX_BYTES) { over = true; res.body.destroy(); reject(fail(`Cronicle answer is larger than ${MAX_BYTES} bytes`, 'too_large', 413)); return; } n += d.length; chunks.push(d); });
        res.body.on('end', resolve); res.body.on('close', resolve); res.body.on('error', (e) => (over ? resolve() : reject(e)));
      });
      return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
    } catch (e) { if (e.code) throw e; throw fail('Cronicle answer could not be read', 'cronicle_error', 502); } finally { clearTimeout(timer); }
  }
  /** Cronicle error bodies: {code:'api'|'event'|'job'|'session'|..., description} with HTTP 200 */
  function mapError(j) {
    const d = String((j && j.description) || '');
    if (/privilege|Failed to locate|not found|No such|does not exist/i.test(d)) return notFound();
    if (/session|api key|invalid|authenticat|expired|disabled/i.test(d) && !/Failed to/i.test(d)) return fail('Cronicle refused the API key', 'upstream_auth_error', 502);
    if (/Missing parameter|Invalid parameter/i.test(d)) return bad('Cronicle refused the parameters');
    return fail('Cronicle returned an error', 'cronicle_error', 502);
  }
  async function raw(action, query, opts = {}) {
    if (!READ.includes(action)) throw fail('internal: action not allowed', 'internal_error', 500);
    const r = await send('GET', action, query);
    if (opts.text) { if (r.status !== 200) throw fail(`Cronicle answered HTTP ${r.status}`, 'cronicle_error', 502); if (r.text.startsWith('{"code"')) { try { throw mapError(JSON.parse(r.text)); } catch (e) { if (e.code) throw e; } } return r.text; }
    if (r.status !== 200) throw fail(`Cronicle answered HTTP ${r.status}`, 'cronicle_error', 502);
    let j; try { j = JSON.parse(r.text); } catch (_e) { throw fail('Cronicle answered a non-JSON body', 'cronicle_error', 502); }
    if (j && j.code !== 0 && j.code !== undefined) throw mapError(j);
    return j;
  }
  /** harmless write-capability probes (ids that cannot exist). Read-only key: every answer is a privilege error. */
  async function probe() {
    if (probed) return; const id = 'gnprobe' + crypto.randomBytes(8).toString('hex');
    for (const action of PROBES) {
      const r = await send('POST', action, null, { id });
      let j = null; try { j = JSON.parse(r.text); } catch (_e) { /* not JSON */ }
      const d = String((j && j.description) || '');
      if (/refused|invalid api key|session/i.test(d) && !/privilege/i.test(d)) throw fail('Cronicle refused the API key', 'upstream_auth_error', 502);
      if (!/does not have the required privileges/i.test(d)) throw fail('refused: the Cronicle API key can write (run / edit / abort / delete) - configure a read-only API key (no privileges)', 'config_error', 503);
    }
    probed = true;
  }
  const get = async (action, q, o) => { await probe(); return raw(action, q, o); };
  const isHiddenEvent = (c, e) => c.hiddenEvents.has(lc(e.id)) || c.hiddenEvents.has(lc(e.title || e.event_title)) || isHiddenCategoryId(c, e.category) || c.hiddenCategories.has(lc(e.category_title));
  let catCache = null;
  async function categories() {
    if (catCache && Date.now() - catCache.at < 20000) return catCache.v; await probe(); const c = cfg();
    const rows = arr((await raw('get_categories')).rows); const hid = new Set(rows.filter((x) => c.hiddenCategories.has(lc(x.id)) || c.hiddenCategories.has(lc(x.title))).map((x) => x.id));
    const v2 = { shown: rows.filter((x) => !hid.has(x.id)), hidden: hid, byId: new Map(rows.map((x) => [x.id, x])) }; catCache = { at: Date.now(), v: v2 }; return v2;
  }
  const isHiddenCategoryId = (c, id) => c.hiddenCategories.has(lc(id)) || (catCache && catCache.v.hidden.has(id));
  /** every event the key may see, minus the hidden ones */
  async function events() { await categories(); const c = cfg(); return arr((await raw('get_schedule')).rows).filter((e) => !isHiddenEvent(c, e)); }
  async function event(id) { v.id(id); await categories(); const c = cfg(); const e = (await raw('get_event', { id })).event; if (!e || isHiddenEvent(c, e)) throw notFound(); return e; }
  return { cfg, get, raw, probe, categories, events, event, isHiddenEvent, ping: () => raw('ping') };
}

module.exports = { createClient, v, fail, bad, notFound, arr, cap, lc, clean, scrub, hostOnly, secs, iso };
