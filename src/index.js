const express = require('express');
const fetch = require('node-fetch');

/**
 * Cronicle sidecar over its REST API. Verified gotchas from the official
 * APIReference.md:
 *  - AUTH: X-API-Key: <key> header (also accepts ?api_key= / body api_key). The key
 *    is created in the admin UI with specific privileges.
 *  - Every command is /api/app/{command}/v1 — the /v1 suffix is MANDATORY.
 *  - Envelope {code:0, ...} on success; on error `code` is NON-ZERO and may be a
 *    STRING (e.g. "session") — so check code !== 0 (NOT code > 0). `description`
 *    carries the error text. We translate that into a thrown error.
 *  - run_event returns `ids` (an ARRAY of job ids), not a single id.
 *  - get_active_jobs returns `jobs` as an OBJECT keyed by job_id (not an array).
 *  - event_id (8 hex chars) differs from job_id (longer). GET commands accept both
 *    GET and POST; we use POST with a JSON body uniformly.
 *  - Default port 3012.
 *
 * Env:
 *   CRONICLE_BASE_URL   e.g. http://localhost:3012
 *   CRONICLE_API_KEY
 */
function baseUrl() {
  const u = process.env.CRONICLE_BASE_URL;
  if (!u) throw new Error('CRONICLE_BASE_URL not set');
  return u.replace(/\/$/, '');
}
function apiKey() {
  const k = process.env.CRONICLE_API_KEY;
  if (!k) throw new Error('CRONICLE_API_KEY not set');
  return k;
}

async function cronicle(command, body = {}) {
  const res = await fetch(`${baseUrl()}/api/app/${command}/v1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-API-Key': apiKey() },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(text ? text.slice(0, 300) : `Cronicle ${res.status}`);
    err.statusCode = res.status; err.code = 'cronicle_error';
    throw err;
  }
  let json;
  try { json = JSON.parse(text); } catch (_e) { return { raw: text }; }
  if (json && json.code !== 0) { // code may be a string on error
    const err = new Error(json.description || `Cronicle error: ${json.code}`);
    err.statusCode = 400; err.code = 'cronicle_error';
    throw err;
  }
  return json;
}

const tools = [
  {
    name: 'cronicle.listEvents',
    description: 'List all scheduled events. Optional offset, limit.',
    input_schema: { type: 'object', properties: { offset: { type: 'integer' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => cronicle('get_schedule', { offset: p.offset ?? 0, limit: p.limit ?? 50 }),
  },
  {
    name: 'cronicle.getEvent',
    description: 'Get one event by id (or title).',
    input_schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => cronicle('get_event', p.id ? { id: p.id } : { title: p.title }),
  },
  {
    name: 'cronicle.createEvent',
    description: 'Create an event. title, enabled, category, plugin, target required. timing is a {hours,minutes,...} object.',
    input_schema: { type: 'object', required: ['title', 'category', 'plugin', 'target'], properties: { title: { type: 'string' }, enabled: { type: 'integer' }, category: { type: 'string' }, plugin: { type: 'string' }, target: { type: 'string' }, timing: { type: 'object' }, timezone: { type: 'string' }, params: { type: 'object' } } },
    required_scope: 'write',
    handler: (p) => cronicle('create_event', { title: p.title, enabled: p.enabled ?? 1, category: p.category, plugin: p.plugin, target: p.target, timing: p.timing, timezone: p.timezone, params: p.params }),
  },
  {
    name: 'cronicle.updateEvent',
    description: 'Update an event by id (partial update; omitted fields are preserved).',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, enabled: { type: 'integer' }, timing: { type: 'object' }, target: { type: 'string' }, params: { type: 'object' } } },
    required_scope: 'write',
    handler: (p) => cronicle('update_event', p),
  },
  {
    name: 'cronicle.deleteEvent',
    description: 'Delete an event by id (fails if it has active jobs).',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => cronicle('delete_event', { id: p.id }),
  },
  {
    name: 'cronicle.runEvent',
    description: 'Run an event now by id. Returns ids (an array of job ids).',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => cronicle('run_event', { id: p.id }),
  },
  {
    name: 'cronicle.getJobStatus',
    description: 'Get the status of a job by job id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    required_scope: 'read',
    handler: (p) => cronicle('get_job_status', { id: p.id }),
  },
  {
    name: 'cronicle.getActiveJobs',
    description: 'Get all currently running jobs (returns jobs as an object keyed by job id).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => cronicle('get_active_jobs', {}),
  },
  {
    name: 'cronicle.abortJob',
    description: 'Abort a running job by job id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => cronicle('abort_job', { id: p.id }),
  },
  {
    name: 'cronicle.updateJob',
    description: 'Update a running job (timeout, retries, notifications) by job id.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, timeout: { type: 'integer' }, retries: { type: 'integer' }, notify_success: { type: 'string' }, notify_fail: { type: 'string' } } },
    required_scope: 'write',
    handler: (p) => cronicle('update_job', p),
  },
  {
    name: 'cronicle.getEventHistory',
    description: 'Get completed job history for one event. Optional offset, limit.',
    input_schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => cronicle('get_event_history', { id: p.id, offset: p.offset ?? 0, limit: p.limit ?? 100 }),
  },
  {
    name: 'cronicle.getHistory',
    description: 'Get global completed job history. Optional offset, limit.',
    input_schema: { type: 'object', properties: { offset: { type: 'integer' }, limit: { type: 'integer' } } },
    required_scope: 'read',
    handler: (p) => cronicle('get_history', { offset: p.offset ?? 0, limit: p.limit ?? 100 }),
  },
  {
    name: 'cronicle.getMasterState',
    description: 'Get the master scheduler state (enabled/disabled).',
    input_schema: { type: 'object', properties: {} },
    required_scope: 'read',
    handler: () => cronicle('get_master_state', {}),
  },
  {
    name: 'cronicle.updateMasterState',
    description: 'Enable (1) or disable (0) the master scheduler.',
    input_schema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'integer' } } },
    required_scope: 'write',
    handler: (p) => cronicle('update_master_state', { enabled: p.enabled }),
  },
];

function loadPro() {
  try {
    const Pro = require('cronicle-ai-connect-pro');
    return typeof Pro === 'function' ? Pro({ cronicle }) : (Array.isArray(Pro) ? Pro : []);
  } catch (_e) { return []; }
}

function buildManifest(all) {
  return {
    protocol: 'servio/1.0',
    plugin: { slug: 'cronicle-ai-connect', name: 'Cronicle AI Connect', version: require('../package.json').version },
    tools: all.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema, required_scope: t.required_scope })),
  };
}

function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const all = [...tools, ...loadPro()];
  const byName = Object.fromEntries(all.map((t) => [t.name, t]));
  app.get('/api/aiconnect-manifest', (req, res) => res.json(buildManifest(all)));
  app.post('/api/aiconnect-tools/:name', async (req, res) => {
    const t = byName[req.params.name];
    if (!t) return res.status(404).json({ success: false, code: 'not_found', error: 'Tool not found' });
    try { res.json({ success: true, data: await t.handler(req.body || {}) }); }
    catch (err) { res.status(err.statusCode || 500).json({ success: false, code: err.code || 'error', error: err.message }); }
  });
  app.get('/health', (req, res) => res.json({ ok: true, tools: all.length }));
  return app;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3296);
  createApp().listen(port, '0.0.0.0', () => console.log(`Cronicle AI Connect on ${port}`));
}

module.exports = { createApp, cronicle, tools };
