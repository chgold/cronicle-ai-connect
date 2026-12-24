'use strict';
/**
 * Cronicle AI Connect - Servio sidecar for Cronicle (scheduler that runs shell jobs), over its master-server API (v0.9.x).
 *
 * 2.0.0 is a rewrite (Deep Research, 2026-12-24). 1.x had no inbound auth (anyone who reached the port could create / update / delete / RUN / abort jobs - shell scripts - with the service key), listened on 0.0.0.0 and returned raw answers. Now:
 *   - inbound: OAuth 2 + PKCE, scope check, per-user rate limit, 127.0.0.1 bind (servio-sidecar-kit 1.2.0, vendored in src/lib);
 *   - upstream: src/services/cronicleApi.js - fixed READ-action allow-list (Cronicle runs jobs on GET too), a write-capable API key is refused by harmless probes, redaction of scripts / params / logs / web hooks, operator hide-lists;
 *   - core = read tools (src/tools.js). Run / abort / enable / create / edit / delete: cronicle-ai-connect-pro (user confirmation).
 * Run: CRONICLE_URL=... CRONICLE_API_KEY=<read-only key, no privileges> [CRONICLE_HIDDEN_CATEGORIES=a,b] [CRONICLE_HIDDEN_EVENTS=id1,title2] SERVIO_PUBLIC_URL=https://... SERVIO_USERS_FILE=... node src/index.js   (listens on 127.0.0.1:${PORT:-4255})
  */
const express = require('express');
const { createServio, listen } = require('./lib/servio-sidecar-kit');
const { createClient } = require('./services/cronicleApi');
const { tools } = require('./tools');

const PORT = 4255;

function createApp(opts = {}) {
  const api = opts.api || createClient(opts.upstreamEnv || process.env);
  const servio = createServio({
    slug: 'cronicle-ai-connect',
    name: 'Cronicle AI Connect',
    version: require('../package.json').version,
    description: 'Cronicle scheduled events, categories, running jobs, job history and redacted logs as read-only Servio tools',
    tools: tools(api),
    port: PORT,
    env: opts.env,
    dataDir: opts.dataDir,
    users: opts.users,
    clients: opts.clients,
    execute: async (tool, params) => tool.handler(params || {}),
  });
  return servio.mount(express(), express);
}

if (require.main === module) {
  listen(createApp(), { port: Number(process.env.PORT || PORT), label: 'Cronicle AI Connect' });
}

module.exports = { createApp };
