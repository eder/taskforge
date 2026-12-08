import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskForgeDatabase } from '@taskforge/persistence';
import { LocalWebCockpitServer } from '../src/local-web-cockpit.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn(); });

async function cockpit() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-cockpit-security-'));
  const db = new TaskForgeDatabase(':memory:');
  const actions: string[] = [];
  const server = new LocalWebCockpitServer({
    repoRoot: repo, db, port: 0,
    onAction: async (action) => { actions.push(action); return { ok: true, message: 'ok' }; },
  });
  cleanup.push(async () => { await server.stop(); db.close(); fs.rmSync(repo, { recursive: true, force: true }); });
  const { url } = await server.start();
  const html = await (await fetch(url)).text();
  const token = /name="taskforge-action-token" content="([a-f0-9]+)"/.exec(html)![1];
  const headers = { 'Content-Type': 'application/json', 'X-TaskForge-Token': token, Origin: url };
  return { url, headers, repo, actions };
}

describe('local cockpit request boundaries', () => {
  it('rejects foreign origins, unexpected hosts, and missing tokens before invoking actions', async () => {
    const { url, headers, actions, repo } = await cockpit();
    for (const badHeaders of [
      { ...headers, Origin: 'https://untrusted.example', 'Content-Type': 'text/plain' },
      { ...headers, Host: 'untrusted.example' },
      { 'Content-Type': 'application/json', Origin: url },
      { ...headers, 'X-TaskForge-Token': 'invalid' },
      { ...headers, 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        // fetch normalizes Host; use a real HTTP request for DNS-rebinding cases.
        const req = request(`${url}/api/action`, { method: 'POST', headers: badHeaders }, (res) => {
          res.resume(); res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.end(JSON.stringify({ action: 'memory_add', payload: { text: 'untrusted' } }));
      });
      expect(status).toBe(403);
    }
    expect(actions).toEqual([]);
    expect(fs.existsSync(path.join(repo, '.taskforge', 'memory.md'))).toBe(false);
    const valid = await fetch(`${url}/api/action`, { method: 'POST', headers, body: '{"action":"undo"}' });
    expect(valid.status).toBe(200);
    expect(actions).toEqual(['undo']);
  });

  it('validates JSON type and shape and stays available after invalid requests', async () => {
    const { url, headers, actions } = await cockpit();
    const plain = await fetch(`${url}/api/action`, { method: 'POST', headers: { ...headers, 'Content-Type': 'text/plain' }, body: '{"action":"undo"}' });
    expect(plain.status).toBe(415);
    for (const body of ['null', '[]', '{', '{}', '{"action":"undo","payload":null}', '{"action":4}']) {
      const res = await fetch(`${url}/api/action`, { method: 'POST', headers, body });
      expect(res.status).toBe(400);
    }
    expect(actions).toEqual([]);
    expect((await fetch(url)).status).toBe(200);
  });

  it('bounds both content-length and chunked action bodies', async () => {
    const { url, headers, actions } = await cockpit();
    const body = JSON.stringify({ action: 'undo', payload: { text: 'x'.repeat(70_000) } });
    expect((await fetch(`${url}/api/action`, { method: 'POST', headers, body })).status).toBe(413);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${url}/api/action`, { method: 'POST', headers }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.write(body.slice(0, 32_000));
      req.end(body.slice(32_000));
    });
    expect(status).toBe(413);
    expect(actions).toEqual([]);
  });

  it('does not let a consumer bind the unauthenticated read API to a public interface', () => {
    const db = new TaskForgeDatabase(':memory:');
    try {
      expect(() => new LocalWebCockpitServer({ repoRoot: '/tmp', db, host: '0.0.0.0' })).toThrow('127.0.0.1');
    } finally { db.close(); }
  });
});
