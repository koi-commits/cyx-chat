'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('../proxy/node_modules/ws');
const { qq } = require('../config/identity');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function waitFor(predicate, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      try {
        const value = predicate();
        if (value) return resolve(value);
      } catch (error) { return reject(error); }
      if (Date.now() >= until) return reject(new Error('Timed out waiting for collector output'));
      setTimeout(poll, 25);
    };
    poll();
  });
}

test('collector downloads a sticker once into test-owned paths and records metadata', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyx-sticker-collector-'));
  const stickerDir = path.join(tempDir, 'stickers');
  const libraryPath = path.join(tempDir, 'library.json');
  const pidPath = path.join(tempDir, 'collector.pid');
  const image = Buffer.from('test-owned sticker payload');
  let downloadCount = 0;
  let onebot;
  let httpServer;
  let child;
  let client;

  t.after(async () => {
    try { client?.close(); } catch {}
    if (child && child.exitCode === null) {
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) child.kill('SIGKILL');
        }, 1000);
        timer.unref();
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    }
    if (onebot) await new Promise(resolve => onebot.close(resolve));
    if (httpServer) await new Promise(resolve => httpServer.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  httpServer = require('node:http').createServer((req, res) => {
    downloadCount++;
    res.writeHead(200, { 'Content-Type': 'image/gif' });
    res.end(image);
  });
  const httpPort = await listen(httpServer);
  onebot = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => onebot.once('listening', resolve));
  const wsPort = onebot.address().port;

  child = spawn(process.execPath, [path.join(__dirname, 'sticker-collector.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      STICKER_COLLECTOR_WS: `ws://127.0.0.1:${wsPort}`,
      STICKER_COLLECTOR_DIR: stickerDir,
      STICKER_COLLECTOR_LIBRARY: libraryPath,
      STICKER_COLLECTOR_PID_FILE: pidPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });

  await waitFor(() => onebot.clients.size === 1 && fs.existsSync(pidPath));
  client = [...onebot.clients][0];
  const stickerEvent = {
    post_type: 'message',
    message_type: 'private',
    user_id: Number(qq.lzt),
    message: [{
      type: 'mface',
      data: {
        url: `http://127.0.0.1:${httpPort}/sticker.gif`,
        pack_id: 'fixture-pack',
        emoji_id: 'fixture-emoji',
        summary: 'fixture sticker',
      },
    }],
  };

  client.send(JSON.stringify(stickerEvent));
  await waitFor(() => fs.existsSync(libraryPath) && JSON.parse(fs.readFileSync(libraryPath, 'utf8')).length === 1);
  const firstLibrary = JSON.parse(fs.readFileSync(libraryPath, 'utf8'));
  assert.equal(firstLibrary[0].packId, 'fixture-pack');
  assert.equal(firstLibrary[0].id, 'fixture-emoji');
  assert.equal(firstLibrary[0].name, 'fixture sticker');
  assert.equal(firstLibrary[0].size, image.length);
  assert.equal(fs.readFileSync(path.join(stickerDir, firstLibrary[0].filename)).toString(), image.toString());
  assert.equal(downloadCount, 1);

  client.send(JSON.stringify(stickerEvent));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(downloadCount, 1, 'duplicate sticker is not fetched again');
  assert.equal(JSON.parse(fs.readFileSync(libraryPath, 'utf8')).length, 1);
  assert.match(output, /已入库/);
});
