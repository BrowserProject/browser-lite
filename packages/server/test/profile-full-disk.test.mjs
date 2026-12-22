// The profile store when the disk is full: a limit on the file size of the running server
// (RLIMIT_FSIZE) cuts writes short like a full disk does. A file is stored completely or not at
// all, and a change that profile.json cannot record is not made.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { request, startCli, stopCli } from './helpers.mjs';

const FILE = 'cookies.db';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bl-profile-full-'));
const limitFiles = (pid, bytes) =>
  spawnSync('prlimit', ['--pid', String(pid), `--fsize=${bytes}:unlimited`]).status === 0;
const skip = spawnSync('prlimit', ['--version']).status !== 0 && 'no prlimit';

let server;
let session;
let headers;
before(async () => {
  server = await startCli({ PROFILE_DIR: dir });
  const opened = await request(server.port, '/profile/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // 100 characters with 6 bytes each in JSON: profile.json gets larger than a small file
    body: JSON.stringify({ device: '\u0001'.repeat(100) }),
  });
  const length = opened.body.readUInt32LE(0);
  ({ session } = JSON.parse(opened.body.subarray(4, 4 + length)));
  headers = { 'X-Profile-Session': session };
});
after(async () => {
  await stopCli(server);
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (urlPath, body) =>
  request(server.port, `/profile/${urlPath}`, { method: 'PUT', headers, body });
const stored = (file) => fs.readFileSync(path.join(dir, file));
const profile = () => stored('profile.json').toString();
const leftovers = () => fs.readdirSync(path.join(dir, 'tmp'));
const bytes = async () => JSON.parse((await request(server.port, '/profile/info')).body).bytes;

test('a write cut short does not replace the good file', { skip }, async () => {
  assert.equal((await put(`files/${FILE}`, Buffer.alloc(50000, 1))).status, 204);
  const before = profile();
  assert.ok(limitFiles(server.child.pid, 100000));
  try {
    assert.equal((await put(`files/${FILE}`, Buffer.alloc(120000, 2))).status, 507);
    assert.deepEqual(stored(`files/${FILE}`), Buffer.alloc(50000, 1));
    assert.equal(profile(), before);
    assert.equal(await bytes(), 50000);
    assert.deepEqual(leftovers(), []);
  } finally {
    limitFiles(server.child.pid, 'unlimited');
  }
});

test('nothing changes when profile.json cannot be written', { skip }, async () => {
  assert.equal((await put(`files/${FILE}`, Buffer.from('old'))).status, 204);
  assert.equal((await put('prefs/settings', '"old"')).status, 204);
  const before = profile();
  assert.ok(limitFiles(server.child.pid, 500));
  try {
    assert.equal((await put(`files/${FILE}`, Buffer.from('new'))).status, 507);
    assert.equal((await put('prefs/settings', '"new"')).status, 507);
    const reset = await request(server.port, '/profile/reset', {
      method: 'POST',
      headers,
      body: '{"all":true}',
    });
    assert.equal(reset.status, 507);
    const opened = await request(server.port, '/profile/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: '\u0001'.repeat(100) }),
    });
    assert.equal(opened.status, 507);
    assert.equal(stored(`files/${FILE}`).toString(), 'old');
    assert.equal(stored('prefs/settings.json').toString(), '"old"');
    assert.equal(profile(), before);
    assert.deepEqual(leftovers(), []);
  } finally {
    limitFiles(server.child.pid, 'unlimited');
  }
  assert.equal((await put(`files/${FILE}`, Buffer.from('new'))).status, 204, 'same session');
  assert.equal(stored(`files/${FILE}`).toString(), 'new');
});
