import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

test('memory dashboard serves its UI and supports protected profile/memory operations', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'unified-dashboard-test-'));
  const port = await freePort();
  const projectRoot = fileURLToPath(new URL('../', import.meta.url));
  const child = spawn(process.execPath, [path.join(projectRoot, 'memory-dashboard.mjs')], {
    cwd: projectRoot,
    env: {
      ...process.env,
      UNIFIED_MCP_DATA_DIR: dataDir,
      MEMORY_HOME: path.join(dataDir, 'memory'),
      MEMORY_DASHBOARD_PORT: String(port),
      MEMORY_DASHBOARD_NO_OPEN: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  try {
    let ready = false;
    for (let i = 0; i < 60; i += 1) {
      if (child.exitCode !== null) throw new Error(`Dashboard exited early: ${stderr}`);
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) { ready = true; break; }
      } catch { /* wait for server startup */ }
      await delay(100);
    }
    assert.equal(ready, true, `Dashboard did not start. ${stderr}`);

    const html = await (await fetch(`${base}/`)).text();
    const token = html.match(/name="memory-token" content="([a-f0-9]+)"/)?.[1];
    assert.ok(token, 'Dashboard session token should be injected into the page.');

    const state = await (await fetch(`${base}/api/state`)).json();
    assert.equal(state.files.length, 3);
    assert.equal(state.activeMemoryFile, 'Save File 1.sqlite');

    const headers = {
      'Content-Type': 'application/json',
      'X-Memory-Token': token,
      Origin: base,
    };
    const createdFile = await fetch(`${base}/api/files`, {
      method: 'POST', headers, body: JSON.stringify({ label: 'Dashboard Test' }),
    });
    assert.equal(createdFile.status, 201);
    const file = await createdFile.json();
    assert.equal(file.fileName, 'Dashboard Test.sqlite');

    const saved = await fetch(`${base}/api/memories`, {
      method: 'POST', headers,
      body: JSON.stringify({ fileName: file.fileName, category: 'project', scope: 'test', title: 'Dashboard entry', content: 'The dashboard can create and edit memories.' }),
    });
    assert.equal(saved.status, 200);
    const savedBody = await saved.json();
    assert.equal(savedBody.saved, 'created');
    assert.equal(savedBody.memories.length, 1);

    const blocked = await fetch(`${base}/api/memories/delete`, {
      method: 'POST', headers: { ...headers, 'X-Memory-Token': 'wrong' },
      body: JSON.stringify({ fileName: file.fileName, id: savedBody.id }),
    });
    assert.equal(blocked.status, 403);
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(1500)]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await rm(dataDir, { recursive: true, force: true });
  }
});
