import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createServer } = require('../sidecars/quota-ui/server.cjs');

function httpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('sidecar server security and /api/usage', () => {
  it('enforces Host, Origin, X-Quota-Ui-Token, CSP, Cache-Control, log redaction, and /api/usage', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sc-'));
    const desktopDir = path.join(tmp, 'desktop');
    const stateDir = path.join(tmp, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const logFile = path.join(desktopDir, 'brain', 'c-web', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, JSON.stringify({
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: new Date().toISOString(),
      model: 'gemini-4-hydrogen-medium',
      input_tokens: 1000,
      cache_read_tokens: 9000,
      output_tokens: 100,
    }) + '\n');

    const logs = [];
    const indexPaths = {
      snapshotFile: path.join(stateDir, 'snap.json'),
      indexFile: path.join(stateDir, 'index.json'),
      backupFile: path.join(stateDir, 'index.json.bak'),
      lockFile: path.join(stateDir, 'index.lock'),
      logFile: path.join(stateDir, 'indexer.log'),
      overrideFile: path.join(stateDir, 'override.json'),
      killSwitchFile: path.join(stateDir, 'disabled'),
    };
    const env = { HOME: tmp, ANTIGRAVITY_APP_DATA_DIR: desktopDir, ANTIGRAVITY_CLI_DATA_DIR: path.join(tmp, 'cli') };

    const { server, sidecarToken } = createServer({
      snapshotFile: indexPaths.snapshotFile,
      indexPaths,
      env,
      logger: (m) => logs.push(m),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      // 1. Index HTML injects sidecar token, CSP, no-store, no wildcard CORS
      const htmlRes = await httpGet(port, '/?token=secret123');
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers['access-control-allow-origin'], undefined);
      assert.equal(htmlRes.headers['cache-control'], 'no-store');
      assert.match(htmlRes.headers['content-security-policy'], /script-src 'self'/);
      assert.ok(htmlRes.body.includes(`<meta name="sidecar-token" content="${sidecarToken}">`));
      assert.ok(logs.every((l) => !l.includes('secret123')));

      // 2. sidecar.json is not served statically
      const scRes = await httpGet(port, '/sidecar.json');
      assert.equal(scRes.status, 404);

      // 3. Host mismatch -> 403, sidecar virtual host quota-cache -> 200
      const badHost = await httpGet(port, '/api/usage', { Host: 'evil.com:80', 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(badHost.status, 403);
      const sidecarHost = await httpGet(port, '/', { Host: 'quota-cache' });
      assert.equal(sidecarHost.status, 200);

      // 4. Cross-site header & invalid Origin -> 403
      const crossSite = await httpGet(port, '/api/usage', { 'Sec-Fetch-Site': 'cross-site', 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(crossSite.status, 403);
      const badOrigin = await httpGet(port, '/api/usage', { Origin: 'https://evil.example', 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(badOrigin.status, 403);

      // 5. Missing token on /api/usage and /api/quota -> 401
      const noTok = await httpGet(port, '/api/usage');
      assert.equal(noTok.status, 401);
      const noQuotaTok = await httpGet(port, '/api/quota');
      assert.equal(noQuotaTok.status, 401);

      // 6. Invalid window -> 400
      const badWin = await httpGet(port, '/api/usage?window=invalid', { 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(badWin.status, 400);

      // 7. Valid /api/usage triggers background refresh and returns structured JSON
      const u1 = await httpGet(port, '/api/usage?window=7d&usd=1', { 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(u1.status, 200);
      await new Promise((r) => setTimeout(r, 80));
      const u2 = await httpGet(port, '/api/usage?window=7d&usd=1', { 'X-Quota-Ui-Token': sidecarToken });
      const data = JSON.parse(u2.body);
      assert.equal(data.summary.total_tokens, 10100);
      assert.equal(data.by_model[0].model, 'gemini-4-hydrogen-medium');
      assert.ok(data.pricing.total_usd > 0);
      assert.ok(Array.isArray(data.by_weekday_hour));
      assert.equal(data.by_weekday_hour.length, 7);
      assert.equal(data.by_weekday_hour[0].length, 24);

      // 8. /api/session security & live transcript analysis
      const noSessTok = await httpGet(port, '/api/session?conversationId=c-web');
      assert.equal(noSessTok.status, 401);

      const badSessId = await httpGet(port, '/api/session?conversationId=../bad', { 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(badSessId.status, 400);

      const sessRes = await httpGet(port, '/api/session?conversationId=c-web', { 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(sessRes.status, 200);
      const sessData = JSON.parse(sessRes.body);
      assert.equal(sessData.session_id, 'c-web');
      assert.equal(sessData.totals.total_tokens, 10100);
      assert.equal(sessData.totals.ctx_crit, 512_000);
      assert.equal(sessData.optimum.score, 100);
      assert.ok(sessData.totals.cache_saved > 0);
      assert.ok(sessData.model_meta && sessData.forecast && sessData.squad);
      assert.ok('project' in sessData);
      assert.ok('account' in sessData);
      assert.ok(Array.isArray(sessData.recent_events));
      assert.ok(Array.isArray(sessData.context_sources));

      const ideRes = await httpGet(port, '/api/usage?window=7d&source=ide', { 'X-Quota-Ui-Token': sidecarToken });
      assert.equal(ideRes.status, 200);

      const viewJsRes = await httpGet(port, '/session-view.js');
      assert.equal(viewJsRes.status, 200);
      assert.match(viewJsRes.headers['content-security-policy'], /script-src 'self'/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
