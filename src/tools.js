'use strict';
/**
 * Cronicle AI Connect - core (free) tools. READ ONLY: every tool has required_scope 'read'. Running, aborting, enabling / disabling, creating, editing and deleting events and jobs (Cronicle runs SHELL SCRIPTS) belong to the
 * Pro package (separate; user confirmation there). Built against Cronicle v0.9.150 - Deep Research; every route was called live with a read-only API key (curl-verify file).
 * ISOLATION (verified live): Cronicle filters events, jobs and history by the API key's category limits; a key that can write is refused (harmless probes). Operator lists CRONICLE_HIDDEN_CATEGORIES / _EVENTS add more.
 * REDACTION: shell scripts, job params and logs go through scrub(); web hook URLs are shown as host only; e-mail addresses only as a count. NOT offered: get_master_state (it lists every event id), users, API keys, activity log,
 * server list, configuration, plugin commands, every write, every GET that would run something (Cronicle accepts all actions with GET).
 */
const { v, bad, arr, cap, lc, clean, scrub, hostOnly, secs, iso } = require('./services/cronicleApi');

const intIn = (p, k, def, min, max) => (p[k] === undefined || p[k] === null || p[k] === '' ? def : v.int(p[k], k, min, max));
const S = {
  page: { type: 'integer', description: 'page number, 1-based (default 1)' },
  pageSize: (def, max = 100) => ({ type: 'integer', description: `rows per page (default ${def}, max ${max})` }),
  eid: { type: 'string', description: 'event id as listEvents returns it' },
  jid: { type: 'string', description: 'job id as getJobHistory / listActiveJobs returns it' },
};

function tools(api) {
  const T = [];
  const add = (name, description, properties, required, handler) => T.push({
    name: `cronicle.${name}`, description, required_scope: 'read',
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
    handler: async (params) => {
      const p = params || {};
      for (const k of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(properties, k) && k !== 'confirmation_id') throw bad(`unknown parameter: ${k}`);
      return handler(p);
    },
  });
  const req = (p, k) => { if (p[k] === undefined || p[k] === null || p[k] === '') throw bad(`${k} is required`); return p[k]; };
  const opt = (p, k) => (p[k] === undefined || p[k] === null || p[k] === '' ? null : p[k]);
  const paging = (p, def = 25) => ({ page: intIn(p, 'page', 1, 1, 100000), size: intIn(p, 'page_size', def, 1, 100) });
  const slice = (rows, { page, size }) => rows.slice((page - 1) * size, page * size);
  const shape = (rows, pg, key) => ({ page: pg.page, page_size: pg.size, total: rows.length, count: slice(rows, pg).length, [key]: slice(rows, pg) });

  const timing = (t) => (t && typeof t === 'object' ? clean({ years: t.years, months: t.months, days: t.days, weekdays: t.weekdays, hours: t.hours, minutes: t.minutes }) : 'manual (not scheduled)');
  const eventOut = (e, cats, full) => {
    const out = clean({ id: e.id, title: e.title, enabled: !!e.enabled, category: (cats.byId.get(e.category) || {}).title, plugin: e.plugin, target: e.target, schedule: timing(e.timing), timezone: e.timezone, notes: cap(e.notes, 300) });
    if (!full) return out;
    const params = {}; for (const [k, val] of Object.entries(e.params || {})) { if (k === 'script') params.script = scrub(val, 2000); else if (typeof val === 'number' || typeof val === 'boolean') params[k] = val; else params[k] = scrub(val, 200); }
    return { ...out, timeout_seconds: e.timeout || undefined, retries: e.retries || 0, max_children: e.max_children || undefined, catch_up: e.catch_up ? true : undefined, params, params_redacted: true,
      web_hook: e.web_hook ? hostOnly(e.web_hook) : undefined, notify_success_recipients: e.notify_success ? String(e.notify_success).split(',').filter(Boolean).length : undefined, notify_fail_recipients: e.notify_fail ? String(e.notify_fail).split(',').filter(Boolean).length : undefined,
      created: iso(e.created), modified: iso(e.modified) };
  };
  const jobRow = (j, cats) => clean({ id: j.id, event_id: j.event, event: j.event_title, category: j.category_title || (cats.byId.get(j.category) || {}).title, started: iso(j.time_start), elapsed_seconds: secs(j.elapsed), success: j.code === undefined ? undefined : Number(j.code) === 0, result_code: j.code, plugin: j.plugin_title || j.plugin, server: undefined });
  const visibleJob = async (j) => { const c = api.cfg(); await api.categories(); return !api.isHiddenEvent(c, { id: j.event, title: j.event_title, category: j.category, category_title: j.category_title }); };

  add('getServerInfo', 'Check that Cronicle answers and report its version, uptime and whether the scheduler is switched on. Hostnames, server lists, configuration and the API key are not returned.', {}, [], async () => {
    const [st, ms] = await Promise.all([api.get('status'), api.raw('get_master_state')]);
    return clean({ reachable: true, version: st.version, uptime_seconds: st.uptime, scheduler_enabled: !!(ms && ms.state && ms.state.enabled) });
  });

  add('listEvents', 'List the scheduled events the key may see: id, title, enabled or not, category, plugin, schedule, timezone, notes - in pages. Optionally only one category or only enabled / disabled. Hidden events are not listed.',
    { category: { type: 'string', description: 'only this category (title as listCategories returns it)' }, enabled: { type: 'boolean', description: 'only enabled (true) or only disabled (false) events' }, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
      const pg = paging(p); const cats = await api.categories(); let rows = await api.events();
      if (opt(p, 'category') !== null) { const c = lc(v.text(p.category, 'category', 100)); rows = rows.filter((e) => lc((cats.byId.get(e.category) || {}).title) === c); }
      if (p.enabled !== undefined && p.enabled !== null) { if (typeof p.enabled !== 'boolean') throw bad('enabled must be true or false'); rows = rows.filter((e) => !!e.enabled === p.enabled); }
      return shape(rows.map((e) => eventOut(e, cats, false)), pg, 'events');
    });
  add('searchEvents', 'Find events whose title, notes or category contain the text (case-insensitive), in pages. The shell script is not searched.', { query: { type: 'string', description: 'text to look for (1-100 characters)' }, page: S.page, page_size: S.pageSize(25) }, ['query'], async (p) => {
    const q = lc(v.text(req(p, 'query'), 'query', 100)); const pg = paging(p); const cats = await api.categories();
    return shape((await api.events()).filter((e) => [e.title, e.notes, (cats.byId.get(e.category) || {}).title].some((f) => lc(f).includes(q))).map((e) => eventOut(e, cats, false)), pg, 'events');
  });
  add('getEvent', 'One event by id: schedule, category, plugin, timeout, retries and its parameters with the shell script REDACTED (URLs cut to host, tokens and passwords blanked, capped). Web hook shown as host only, e-mail addresses only as a count. A hidden or unknown id answers not found.', { id: S.eid }, ['id'], async (p) => {
    const cats = await api.categories(); return { event: eventOut(await api.event(req(p, 'id')), cats, true) };
  });

  add('listCategories', 'List the event categories that contain at least one event the key may see (title, enabled, concurrency limit) with the number of visible events in each (computed here). Cronicle lists every category to every key, so categories without a visible event, and hidden ones, are left out.', { page: S.page, page_size: S.pageSize(50) }, [], async (p) => {
    const cats = await api.categories(); const evs = await api.events(); const pg = paging(p, 50);
    return shape(cats.shown.filter((c) => evs.some((e) => e.category === c.id)).map((c) => clean({ id: c.id, title: c.title, enabled: !!c.enabled, max_concurrent_jobs: c.max_children || undefined, event_count: evs.filter((e) => e.category === c.id).length })), pg, 'categories');
  });
  add('listPlugins', 'List the job plugins (id, title, enabled) - what kinds of jobs Cronicle can run. Commands and plugin settings are not returned.', { page: S.page, page_size: S.pageSize(50) }, [], async (p) => {
    await api.probe(); return shape(arr((await api.raw('get_plugins')).rows).map((x) => ({ id: x.id, title: x.title, enabled: !!x.enabled })), paging(p, 50), 'plugins');
  });

  add('listActiveJobs', 'The jobs running right now (id, event, category, start time, elapsed, progress). Jobs of hidden events are not listed.', {}, [], async () => {
    const cats = await api.categories(); const j = await api.get('get_active_jobs'); const rows = [];
    for (const job of Object.values(j.jobs || {})) if (await visibleJob(job)) rows.push(clean({ ...jobRow(job, cats), progress_percent: typeof job.progress === 'number' ? Math.round(job.progress * 100) : undefined }));
    return { count: rows.length, jobs: rows };
  });
  add('getJobStatus', 'One job by id (running or finished): event, category, start, elapsed, result, description and its parameters REDACTED like getEvent. A hidden or unknown job answers not found.', { id: S.jid }, ['id'], async (p) => {
    const cats = await api.categories(); const j = (await api.get('get_job_status', { id: v.id(req(p, 'id')) })).job;
    if (!j || !(await visibleJob(j))) throw require('./services/cronicleApi').notFound();
    const params = {}; for (const [k, val] of Object.entries(j.params || {})) params[k] = k === 'script' ? scrub(val, 2000) : typeof val === 'number' || typeof val === 'boolean' ? val : scrub(val, 200);
    return { job: clean({ ...jobRow(j, cats), complete: j.complete === undefined ? undefined : !!j.complete, description: scrub(j.description, 500), notes: cap(j.notes, 300), params, params_redacted: true, log_size_bytes: j.log_file_size, retries: j.retries || undefined, source: j.source, type: j.type }) };
  });
  add('getJobLog', 'The last lines of one job\'s output (default 100, max 500), every line REDACTED (URLs cut to host, tokens / passwords / keys blanked) and cut to 500 characters. A hidden or unknown job answers not found.', { id: S.jid, lines: { type: 'integer', description: 'how many lines from the end (default 100, max 500)' } }, ['id'], async (p) => {
    const id = v.id(req(p, 'id')); const n = intIn(p, 'lines', 100, 1, 500); const j = (await api.get('get_job_status', { id })).job;
    if (!j || !(await visibleJob(j))) throw require('./services/cronicleApi').notFound();
    const text = await api.raw('get_job_log', { id }, { text: true }); const all = text.split('\n'); const tail = all.slice(-n - 1).filter((l, i, a) => !(i === a.length - 1 && l === ''));
    return { id, total_lines: all.length, returned: tail.length, redacted: true, lines: tail.map((l) => scrub(l, 500)) };
  });
  const histRows = async (query, cats) => { const rows = arr((await api.get(query.id ? 'get_event_history' : 'get_history', { ...query, limit: 500 })).rows); const out = []; for (const r of rows) if (await visibleJob(r)) out.push(jobRow(r, cats)); return out; };
  add('getJobHistory', 'The history of finished jobs, newest first, in pages: job id, event, category, start, elapsed, success or failure. Optionally only failures. Jobs of hidden events are not listed. Cronicle keeps up to 500 most recent here.', { only_failed: { type: 'boolean', description: 'only jobs that failed' }, page: S.page, page_size: S.pageSize(25) }, [], async (p) => {
    const cats = await api.categories(); if (p.only_failed !== undefined && p.only_failed !== null && typeof p.only_failed !== 'boolean') throw bad('only_failed must be true or false'); let rows = await histRows({}, cats); if (p.only_failed === true) rows = rows.filter((r) => r.success === false);
    return shape(rows, paging(p), 'jobs');
  });
  add('getEventHistory', 'The finished jobs of ONE event, newest first, in pages. A hidden or unknown id answers not found.', { id: S.eid, page: S.page, page_size: S.pageSize(25) }, ['id'], async (p) => {
    const e = await api.event(req(p, 'id')); const cats = await api.categories(); return { event_id: e.id, title: e.title, ...shape(await histRows({ id: e.id }, cats), paging(p), 'jobs') };
  });
  add('getEventRunStats', 'Run statistics of ONE event computed from its history: runs, successes, failures, success rate, average / slowest run time, last run. A hidden or unknown id answers not found.', { id: S.eid }, ['id'], async (p) => {
    const e = await api.event(req(p, 'id')); const cats = await api.categories(); const rows = await histRows({ id: e.id }, cats); const ok = rows.filter((r) => r.success === true).length; const el = rows.map((r) => r.elapsed_seconds).filter((x) => typeof x === 'number');
    return clean({ event_id: e.id, title: e.title, runs: rows.length, succeeded: ok, failed: rows.filter((r) => r.success === false).length, success_rate: rows.length ? Math.round((ok / rows.length) * 1000) / 10 : undefined, average_seconds: el.length ? secs(el.reduce((a, b) => a + b, 0) / el.length) : undefined, slowest_seconds: el.length ? Math.max(...el) : undefined, last_run: rows[0] && rows[0].started });
  });
  add('getFailedJobs', 'The most recent failed jobs (newest first, default 20, max 100). Jobs of hidden events are not listed.', { limit: { type: 'integer', description: 'how many (default 20, max 100)' } }, [], async (p) => {
    const limit = intIn(p, 'limit', 20, 1, 100); const rows = (await histRows({}, await api.categories())).filter((r) => r.success === false).slice(0, limit); return { count: rows.length, jobs: rows };
  });
  add('getSchedulerState', 'Whether the scheduler is switched on, and how many visible events are enabled or disabled. (The raw scheduler state lists every event id, so it is not returned.)', {}, [], async () => {
    const ms = await api.get('get_master_state'); const evs = await api.events();
    return { scheduler_enabled: !!(ms && ms.state && ms.state.enabled), events: evs.length, enabled: evs.filter((e) => e.enabled).length, disabled: evs.filter((e) => !e.enabled).length };
  });
  add('getStatistics', 'Totals computed from what the key may see: events (enabled / disabled), categories, jobs in the history with successes and failures, and jobs running now. Hidden items are not counted.', {}, [], async () => {
    const cats = await api.categories(); const evs = await api.events(); const hist = await histRows({}, cats); const act = await api.get('get_active_jobs'); let running = 0; for (const j of Object.values(act.jobs || {})) if (await visibleJob(j)) running += 1;
    return { events: evs.length, enabled_events: evs.filter((e) => e.enabled).length, categories: cats.shown.filter((c) => evs.some((e) => e.category === c.id)).length, jobs_in_history: hist.length, succeeded: hist.filter((r) => r.success === true).length, failed: hist.filter((r) => r.success === false).length, running_now: running };
  });

  return T.map((t) => ({ ...t, description: cap(t.description, 600) }));
}

module.exports = { tools };
