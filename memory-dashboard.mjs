import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  copyMemories, createMemoryFile, deleteMemory, initializeAndGetState,
  listMemories, saveMemory, setActiveMemoryFile,
} from './memory-store.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(ROOT, 'dashboard');
const HOST = '127.0.0.1';
const PORT = Number.parseInt(process.env.MEMORY_DASHBOARD_PORT || '8765', 10);
const TOKEN = randomBytes(32).toString('hex');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };

function json(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function localHost(req) {
  try {
    const host = new URL(`http://${req.headers.host || ''}`).hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost';
  } catch { return false; }
}

function sameToken(value) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(value);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 128 * 1024) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendStatic(res, name, token) {
  const file = path.join(UI_DIR, name);
  const ext = path.extname(file);
  let content = readFileSync(file);
  if (name === 'index.html') content = Buffer.from(content.toString('utf8').replaceAll('__MEMORY_TOKEN__', token));
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': content.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(content);
}

const server = http.createServer(async (req, res) => {
  if (!localHost(req)) return json(res, 403, { error: 'Local access only.' });
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  try {
    if (req.method === 'GET' && url.pathname === '/') return sendStatic(res, 'index.html', TOKEN);
    if (req.method === 'GET' && ['/styles.css', '/app.js'].includes(url.pathname)) return sendStatic(res, url.pathname.slice(1), TOKEN);
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, name: 'Memory Dashboard', version: '2.0.0' });

    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin) {
          const parsed = new URL(origin);
          if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) return json(res, 403, { error: 'Cross-origin requests are not allowed.' });
        }
        if (!sameToken(req.headers['x-memory-token'])) return json(res, 403, { error: 'Session token missing or invalid. Refresh the dashboard.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, initializeAndGetState());
      if (req.method === 'GET' && url.pathname === '/api/memories') {
        const fileName = url.searchParams.get('fileName');
        if (!fileName) throw new Error('Select a memory file first.');
        return json(res, 200, { fileName, memories: listMemories(fileName) });
      }
      if (req.method === 'POST' && url.pathname === '/api/active') {
        const body = await readBody(req);
        const settings = setActiveMemoryFile(body.fileName);
        return json(res, 200, { ...settings, state: initializeAndGetState() });
      }
      if (req.method === 'POST' && url.pathname === '/api/files') {
        const body = await readBody(req);
        const result = createMemoryFile(body.label);
        return json(res, 201, { ...result, state: initializeAndGetState() });
      }
      if (req.method === 'POST' && url.pathname === '/api/memories') {
        const body = await readBody(req);
        if (!body.fileName) throw new Error('Select a memory file first.');
        const result = saveMemory(body);
        return json(res, 200, { ...result, memories: listMemories(body.fileName) });
      }
      if (req.method === 'POST' && url.pathname === '/api/memories/delete') {
        const body = await readBody(req);
        const result = deleteMemory(body.fileName, body.id);
        return json(res, 200, { ...result, memories: listMemories(body.fileName) });
      }
      if (req.method === 'POST' && url.pathname === '/api/copy') {
        const body = await readBody(req);
        const result = copyMemories(body.sourceFileName, body.targetFileName, body.ids);
        return json(res, 200, { ...result, memories: listMemories(body.targetFileName) });
      }
      return json(res, 404, { error: 'Unknown API endpoint.' });
    }
    return json(res, 404, { error: 'Not found.' });
  } catch (error) {
    return json(res, 400, { error: error.message || 'Request failed.' });
  }
});

initializeAndGetState();
server.listen(PORT, HOST, () => {
  const address = `http://${HOST}:${PORT}`;
  process.stdout.write(`Memory Dashboard is running at ${address}\n`);
  process.stdout.write('This dashboard is only reachable from this computer. Keep this window open while using it.\n');
  if (process.platform === 'win32' && process.env.MEMORY_DASHBOARD_NO_OPEN !== '1') {
    const child = spawn('cmd.exe', ['/c', 'start', '', address], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  }
});

process.on('SIGINT', () => { server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
