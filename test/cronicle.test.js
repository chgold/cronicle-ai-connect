'use strict';
// node --test test/   - unit tests against a fake Cronicle (no network). Live run: /workspace/platforms/sidecar-instances/qa/plans/cronicle.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const kit = require('../src/lib/servio-sidecar-kit');
const { createApp } = require('../src/index');
const { v, scrub, hostOnly } = require('../src/services/cronicleApi');
const { tools } = require('../src/tools');
const { testUsers, listen, token, call } = require('./helpers');

const seen = []; const TOKEN = 'tok_SECRET123456'; const HOOK = 'HOOKKEY-9876';
const EV = [{ id: 'e1', title: 'Backup', category: 'c1', enabled: 1, plugin: 'shellplug', target: 'allgrp', timing: { hours: [3], minutes: [0] }, params: { script: `echo upload token=${TOKEN}`, annotate: 0 }, web_hook: `http://hooks.test/x?key=${HOOK}`, notify_fail: 'a@b.c,d@e.f' },
  { id: 'e2', title: 'Payroll', category: 'c2', enabled: 0, plugin: 'shellplug', target: 'allgrp', timing: false, params: { script: 'echo pay' } }, { id: 'e3', title: 'Hidden By Operator', category: 'c1', enabled: 0, plugin: 'shellplug', target: 'allgrp', params: {} }];
const CATS = [{ id: 'c1', title: 'Public', enabled: 1 }, { id: 'c2', title: 'Secret', enabled: 1 }, { id: 'c3', title: 'Empty', enabled: 1 }];
function upstream(opts = {}) {
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => {
      seen.push({ method: req.method, url: req.url }); const u = new URL(req.url, 'http://x'); const m = /^\/api\/app\/([a-z_]+)\/v1$/.exec(u.pathname); const act = m && m[1];
      const send = (b, st = 200, type = 'application/json') => { res.writeHead(st, { 'content-type': type }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
      if (req.headers['x-api-key'] !== 'good-key') return send({ code: 'session', description: 'API Key is invalid' });
      if (req.method === 'POST') return send(opts.writer && act !== 'delete_event' ? { code: 'event', description: 'Failed to locate event: x' } : { code: 'api', description: `API Key ('k') does not have the required privileges to perform this action (${act}).` });
      if (act === 'status') return send({ code: 0, version: '0.9.150', uptime: 10, hostname: 'secret-host' });
      if (act === 'get_master_state') return send({ code: 0, state: { enabled: true, cursors: { e1: 1, e2: 2 } } });
      if (act === 'get_categories') return send({ code: 0, rows: CATS });
      if (act === 'get_schedule') return send({ code: 0, rows: EV.filter((e) => e.id !== 'e2') });
      if (act === 'get_event') { const e = EV.find((x) => x.id === u.searchParams.get('id')); return e && e.id !== 'e2' ? send({ code: 0, event: e }) : send({ code: 'api', description: "API Key ('k') does not have the required privileges to perform this action (cat_c2)." }); }
      if (act === 'get_history') return send({ code: 0, rows: [{ id: 'j1', event: 'e1', event_title: 'Backup', category: 'c1', code: 0, elapsed: 2 }, { id: 'j2', event: 'e3', event_title: 'Hidden By Operator', category: 'c1', code: 0, elapsed: 1 }] });
      if (act === 'get_job_status') { const id = u.searchParams.get('id'); return id === 'j1' ? send({ code: 0, job: { id: 'j1', event: 'e1', event_title: 'Backup', category: 'c1', code: 0, elapsed: 2, params: { script: `curl -H "Authorization: Bearer ${TOKEN}" http://x/y` }, hostname: 'secret-host', log_file: '/var/log/x' } }) : id === 'j2' ? send({ code: 0, job: { id: 'j2', event: 'e3', event_title: 'Hidden By Operator', category: 'c1', code: 0 } }) : send({ code: 'job', description: 'Failed to locate job' }); }
      if (act === 'get_job_log') return send(`start\npassword=${TOKEN}\ndone\n`, 200, 'text/plain');
      return send({ code: 1, description: 'Unsupported API' });
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
async function setup(extra = {}, opts = {}) {
  const up = await upstream(opts);
  const upstreamEnv = { CRONICLE_URL: up.url, CRONICLE_API_KEY: 'good-key', CRONICLE_HIDDEN_EVENTS: 'Hidden By Operator', ...extra };
  const app = createApp({ upstreamEnv, env: {}, dataDir: null, users: testUsers(kit), clients: kit.loadClients({}) });
  const s = await listen(app); const tok = await token(s.base, { user: 'reader', scope: 'read' });
  return { up, s, tok, close: () => { s.srv.close(); up.srv.close(); } };
}
const run = async (x, name, body) => { const r = await call(x.s.base, `cronicle.${name}`, x.tok, body); return { status: r.status, text: await r.text() }; };
const data = (r) => JSON.parse(r.text).data;

test('manifest: read-only tools, nothing that runs / aborts / edits', () => {
  const t = tools({});
  assert.ok(t.length >= 15);
  for (const x of t) { assert.strictEqual(x.required_scope, 'read'); assert.strictEqual(x.input_schema.additionalProperties, false); assert.ok(x.annotations.readOnlyHint); assert.ok(/^cronicle\.(get|list|search)[A-Z]/.test(x.name), x.name); }
  assert.ok(!t.some((x) => /^cronicle\.(run|abort|enable|disable|create|update|delete|pause|resume|flush)/i.test(x.name)));
});

test('scrub and validation', () => {
  assert.ok(!scrub(`curl https://h.test/p?token=${TOKEN} -H "Authorization: Bearer ${TOKEN}" password=hunter22`).includes(TOKEN)); assert.ok(!scrub('password=hunter22').includes('hunter22'));
  assert.strictEqual(hostOnly('http://h.test:8/x?k=1'), 'http://h.test:8/[redacted]'); assert.throws(() => v.id('../x')); assert.throws(() => v.id('a b'));
});

test('redaction, hiding, unified errors; only GET (plus the probes) reach Cronicle', async () => {
  const x = await setup();
  try {
    assert.strictEqual((await call(x.s.base, 'cronicle.listEvents', null, {})).status, 401);
    const l = await run(x, 'listEvents', {}); assert.strictEqual(data(l).total, 1); assert.ok(!/Payroll|Hidden By Operator/.test(l.text));
    const e = await run(x, 'getEvent', { id: 'e1' }); assert.strictEqual(e.status, 200); assert.ok(!e.text.includes(TOKEN) && !e.text.includes(HOOK) && !/a@b\.c/.test(e.text)); assert.strictEqual(data(e).event.notify_fail_recipients, 2);
    for (const id of ['e2', 'e3', 'nope']) assert.strictEqual((await run(x, 'getEvent', { id })).status, 404, id);
    const c = await run(x, 'listCategories', {}); assert.deepStrictEqual(data(c).categories.map((k) => k.title), ['Public']);
    const j = await run(x, 'getJobStatus', { id: 'j1' }); assert.ok(!j.text.includes(TOKEN) && !/secret-host|log_file|var\/log/.test(j.text));
    assert.strictEqual((await run(x, 'getJobStatus', { id: 'j2' })).status, 404);
    const lg = await run(x, 'getJobLog', { id: 'j1' }); assert.ok(!lg.text.includes(TOKEN)); assert.ok(/password=\[redacted\]/.test(lg.text));
    assert.strictEqual(data(await run(x, 'getJobHistory', {})).total, 1);
    const sm = await run(x, 'getSchedulerState', {}); assert.ok(!/cursors/.test(sm.text));
    const si = await run(x, 'getServerInfo', {}); assert.ok(!/secret-host/.test(si.text));
    for (const q of seen) assert.ok(q.method === 'GET' || /\/(run_event|update_event|delete_event|abort_job|update_job)\/v1$/.test(q.url), `${q.method} ${q.url}`);
    assert.ok(!seen.some((q) => /\/(run_event|abort_job|update_event|delete_event|create_event|update_job)\//.test(q.url) && q.method === 'GET'));
  } finally { x.close(); }
});

test('a write-capable key is refused; a wrong key is a plain error', async () => {
  const w = await setup({}, { writer: true });
  try { const r = await run(w, 'listEvents', {}); assert.notStrictEqual(r.status, 200); assert.ok(/can write/.test(r.text)); } finally { w.close(); }
  const b = await setup({ CRONICLE_API_KEY: 'bad-key' });
  try { const r = await run(b, 'listEvents', {}); assert.notStrictEqual(r.status, 200); assert.ok(!r.text.includes('bad-key')); } finally { b.close(); }
});

test('validation errors are 422', async () => {
  const x = await setup();
  try { for (const [n, b] of [['getEvent', {}], ['getEvent', { id: '../x' }], ['getJobLog', { id: 'a', lines: 501 }], ['listEvents', { page: 0 }], ['listEvents', { enabled: 'yes' }], ['getServerInfo', { evil: 1 }]]) assert.strictEqual((await run(x, n, b)).status, 422, n); } finally { x.close(); }
});
