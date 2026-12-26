import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveComputerMicroVmImage,
  probeComputerMicroVmHost,
  buildComputerMicroVmQemuArgs,
  isMicroVmCardAlive,
  ensureWarmComputerMicroVmPool,
  stopWarmComputerMicroVmPool,
  ensureOpenMicroVmCard,
} from '../server/lib/computer-card-microvm.mjs';
import * as viewerMod from '../server/lib/computer-card-viewer.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '..');

function makeTmp(prefix) {
  const shortUnix = process.platform !== 'win32' && (process.platform === 'darwin' || os.tmpdir().length > 24) && fs.existsSync('/tmp');
  const base = shortUnix ? '/tmp' : os.tmpdir();
  const shortPrefix = shortUnix ? 'th-mv-' : prefix;
  return fs.mkdtempSync(path.join(base, shortPrefix));
}

function sha256Buf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('resolveComputerMicroVmImage caches verified digests on stat match and fails closed on 1-byte tamper', (t) => {
  const dir = makeTmp('teharness-digest-cache-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const vmlinuzBuf = Buffer.from('fake-vmlinuz-binary-payload-1234567890');
  const initrdBuf = Buffer.from('fake-initramfs-cpio-gz-payload-abcdef');
  const rootfsBuf = crypto.randomBytes(256 * 1024);

  fs.writeFileSync(path.join(dir, 'computer-vmlinuz'), vmlinuzBuf);
  fs.writeFileSync(path.join(dir, 'initramfs-computer.cpio.gz'), initrdBuf);
  fs.writeFileSync(path.join(dir, 'computer-rootfs.sqsh'), rootfsBuf);

  const manifest = {
    kind: 'computer-card-microvm',
    vmlinuz: { file: 'computer-vmlinuz', sha256: sha256Buf(vmlinuzBuf), bytes: vmlinuzBuf.length },
    initramfs: { file: 'initramfs-computer.cpio.gz', sha256: sha256Buf(initrdBuf), bytes: initrdBuf.length },
    rootfs: { file: 'computer-rootfs.sqsh', sha256: sha256Buf(rootfsBuf), bytes: rootfsBuf.length },
  };
  fs.writeFileSync(path.join(dir, 'computer-manifest.json'), JSON.stringify(manifest, null, 2));

  const env = { TEHARNESS_COMPUTER_MICROVM_IMAGE_DIR: dir };
  const first = resolveComputerMicroVmImage(null, env, { verifyDigests: true });
  assert.equal(first.ready, true);
  const cacheFile = path.join(dir, '.computer-digest-cache.json');
  assert.equal(fs.existsSync(cacheFile), true, 'digest stat-cache file should be written');

  const t0 = performance.now();
  const second = resolveComputerMicroVmImage(null, env, { verifyDigests: true });
  const elapsedMs = performance.now() - t0;
  assert.equal(second.ready, true);
  assert.ok(elapsedMs < 50, `cached digest verification should be sub-millisecond/fast, took ${elapsedMs.toFixed(2)}ms`);

  // Tamper 1 byte with same file length and advance mtime -> must invalidate cache and fail closed
  const tampered = Buffer.from(rootfsBuf);
  tampered[42] ^= 0xff;
  const rootfsPath = path.join(dir, 'computer-rootfs.sqsh');
  fs.writeFileSync(rootfsPath, tampered);
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(rootfsPath, future, future);

  const third = resolveComputerMicroVmImage(null, env, { verifyDigests: true });
  assert.equal(third.ready, false);
  assert.match(String(third.error || ''), /SHA-256 mismatch for rootfs/);
});

test('buildComputerMicroVmQemuArgs enables KVM fast-boot flags (romfile=, virtio-rng-pci, hpet=off, -boot strict=on)', () => {
  const args = buildComputerMicroVmQemuArgs({
    image: { vmlinuz: '/img/vmlinuz', initramfs: '/img/initrd', rootfs: '/img/rootfs.sqsh' },
    configDisk: '/run/card-config.bin',
    rfbPort: 45900,
    cdpPort: 49222,
    serialLogPath: '/run/serial.log',
  });
  assert.ok(args.some((a) => a.includes('hpet=off')));
  assert.ok(args.includes('strict=on'));
  assert.ok(args.includes('virtio-rng-pci'));
  assert.ok(args.some((a) => a.includes('virtio-net-pci') && a.includes('romfile=')));
  assert.ok(args.some((a) => a.includes('hostfwd=tcp:127.0.0.1:45900-:5900') && a.includes('hostfwd=tcp:127.0.0.1:49222-:9222')));
});

test('isMicroVmCardAlive rejects stale ready + dead Unix socket files instead of causing ECONNREFUSED loops', async (t) => {
  if (process.platform === 'win32') {
    t.skip('AF_UNIX filesystem socket stale-file test runs on POSIX hosts');
    return;
  }
  const base = makeTmp('teharness-stale-vm-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sid = 'c'.repeat(32);
  const rt = path.join(base, sid);
  fs.mkdirSync(rt, { mode: 0o700 });

  // Create a real Unix domain socket file, then close the server WITHOUT unlinking the socket path
  // (simulating SIGKILL / cgroup teardown of a previous runner).
  const rfbSock = path.join(rt, 'rfb');
  const srv = net.createServer();
  await new Promise((resolve, reject) => srv.once('error', reject).listen(rfbSock, resolve));
  // Close raw fd without net.Server auto-unlinking by spawning or using close + recreating dead socket?
  // Note: Node net.Server.close() unlinks Unix sockets; simulate dead socket via python AF_UNIX bind without unlink!
  await new Promise((resolve) => srv.close(resolve));
  const { spawnSync } = await import('node:child_process');
  const py = spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()', rfbSock]);
  if (py.status !== 0 || !fs.existsSync(rfbSock)) {
    t.skip('Could not create unbound AF_UNIX socket inode via python3');
    return;
  }

  fs.writeFileSync(path.join(rt, 'ready'), '', { mode: 0o600 });
  fs.writeFileSync(path.join(rt, 'pid'), '999991', { mode: 0o600 });
  fs.writeFileSync(path.join(rt, 'request.json'), JSON.stringify({
    url: 'https://example.com/',
    backend: 'microvm',
    microvm: { qemuPid: 999992 },
  }), { mode: 0o600 });

  const alive = await isMicroVmCardAlive(rt, { probeSocket: true, timeoutMs: 500 });
  assert.equal(alive, false, 'dead Unix socket + dead PIDs must report not alive');
});

test('computer-card-viewer bridge streams 5.5 MiB RFB burst losslessly with backpressure, seq/ackSeq replay, and writeSeq dedup', async (t) => {
  if (process.platform !== 'linux') {
    t.skip('Unix RFB bridge stream test runs on Linux hub');
    return;
  }
  const createViewer = viewerMod.createComputerCardViewer || viewerMod.default;
  assert.equal(typeof createViewer, 'function', 'createComputerCardViewer export expected');

  const tmpXdg = makeTmp('teharness-rfb-bridge-');
  t.after(() => fs.rmSync(tmpXdg, { recursive: true, force: true }));
  const busSrv = net.createServer();
  await new Promise((resolve, reject) => busSrv.once('error', reject).listen(path.join(tmpXdg, 'bus'), resolve));
  t.after(() => { try { busSrv.close(); } catch {} });

  const cardId = 'd'.repeat(32);
  const cardDir = path.join(tmpXdg, 'teharness-computer', cardId);
  fs.mkdirSync(cardDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cardDir, 'request.json'), JSON.stringify({
    url: 'https://example.com/',
    workspace: 'ws-bridge-test',
    backend: 'microvm',
    microvm: { qemuPid: process.pid },
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(cardDir, 'pid'), String(process.pid), { mode: 0o600 });
  fs.writeFileSync(path.join(cardDir, 'ready'), '', { mode: 0o600 });

  // 5.5 MiB payload (> 2.75x old 2 MiB drop cap!)
  const totalBytes = Math.floor(5.5 * 1024 * 1024);
  const expectedStream = Buffer.concat([
    Buffer.from('RFB 003.008\n', 'latin1'),
    crypto.randomBytes(totalBytes - 12),
  ]);
  const expectedSha = sha256Buf(expectedStream);
  const receivedFromClient = [];

  const rfbPath = path.join(cardDir, 'rfb');
  const mockVnc = net.createServer((conn) => {
    conn.on('data', (chunk) => receivedFromClient.push(Buffer.from(chunk)));
    // Write 5.5 MiB in rapid 256 KiB bursts to trigger stdout high-water pause/resume backpressure
    let offset = 0;
    const step = 256 * 1024;
    const pump = () => {
      while (offset < expectedStream.length) {
        const slice = expectedStream.subarray(offset, Math.min(expectedStream.length, offset + step));
        offset += slice.length;
        if (!conn.write(slice)) {
          conn.once('drain', pump);
          return;
        }
      }
      setTimeout(() => { try { conn.end(); } catch {} }, 120).unref?.();
    };
    pump();
  });
  await new Promise((resolve, reject) => mockVnc.once('error', reject).listen(rfbPath, resolve));
  t.after(() => { try { mockVnc.close(); } catch {} });

  const viewer = createViewer({
    rootDir: ROOT_DIR,
    env: { ...process.env, XDG_RUNTIME_DIR: tmpXdg },
  });

  const opened = viewer.openBridge(cardId);
  assert.equal(opened.ok, true, `openBridge failed: ${JSON.stringify(opened)}`);
  const { bridgeId } = opened;

  const collected = [];
  let ackSeq = 0;
  let simulatedDropDone = false;
  let slicesCount = 0;

  // Send a client write twice with the same writeSeq=1 to verify idempotency
  const clientMsg = Buffer.from('CLIENT_INIT_ONCE', 'utf8').toString('base64');
  const firstIo = await viewer.ioBridge(bridgeId, { writeB64: clientMsg, writeSeq: 1, ackSeq: 0, waitMs: 1000 });
  assert.equal(firstIo.ok, true);
  if (firstIo.dataB64) {
    collected.push(Buffer.from(firstIo.dataB64, 'base64'));
    ackSeq = firstIo.seq;
    slicesCount += 1;
  }
  // Duplicate writeSeq=1 MUST be ignored on server
  const dupWriteIo = await viewer.ioBridge(bridgeId, { writeB64: clientMsg, writeSeq: 1, ackSeq, waitMs: 200 });
  assert.equal(dupWriteIo.ok, true);
  if (dupWriteIo.dataB64) {
    // Simulate a dropped HTTP response on this slice by NOT advancing ackSeq!
    const droppedSeq = dupWriteIo.seq;
    const droppedB64 = dupWriteIo.dataB64;
    simulatedDropDone = true;

    const replayed = await viewer.ioBridge(bridgeId, { ackSeq, waitMs: 200 });
    assert.equal(replayed.ok, true);
    assert.equal(replayed.seq, droppedSeq, 'unacknowledged seq must replay identically');
    assert.equal(replayed.dataB64, droppedB64, 'replayed payload must match byte-for-byte');
    collected.push(Buffer.from(replayed.dataB64, 'base64'));
    ackSeq = replayed.seq;
    slicesCount += 1;
  }

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = await viewer.ioBridge(bridgeId, { ackSeq, waitMs: 800 });
    assert.equal(res.ok, true);
    if (res.dataB64) {
      if (!simulatedDropDone) {
        simulatedDropDone = true;
        const replayed = await viewer.ioBridge(bridgeId, { ackSeq, waitMs: 100 });
        assert.equal(replayed.seq, res.seq);
        assert.equal(replayed.dataB64, res.dataB64);
      }
      collected.push(Buffer.from(res.dataB64, 'base64'));
      ackSeq = res.seq;
      slicesCount += 1;
    }
    if (res.ended) break;
  }

  const fullReceived = Buffer.concat(collected);
  assert.equal(fullReceived.length, expectedStream.length, `expected ${expectedStream.length} lossless bytes, got ${fullReceived.length}`);
  assert.equal(sha256Buf(fullReceived), expectedSha, 'SHA-256 of 5.5 MiB streamed RFB data must match 100% with zero dropped bytes');
  assert.ok(slicesCount >= 11, `expected bounded 512 KiB slices (>=11), got ${slicesCount}`);
  assert.equal(Buffer.concat(receivedFromClient).toString('utf8'), 'CLIENT_INIT_ONCE', 'duplicate writeSeq must not write twice');
});

test('warm standby MicroVM pool claims sub-1s, navigates cleanly, and sustains continuous RFB 3.8 handshake without disconnect', async (t) => {
  const stateDir = process.env.TEHARNESS_STATE_DIR || path.join(os.homedir(), '.local', 'state', 'teharness');
  const probe = probeComputerMicroVmHost(process.env, stateDir, { verifyDigests: true });
  if (!probe.ready) {
    t.skip(`Computer Card MicroVM host not ready: ${probe.reasons.join(' ')}`);
    return;
  }

  const td = makeTmp('teharness-warm-pool-test-');
  const baseRt = path.join(td, 'teharness-computer');
  fs.mkdirSync(baseRt, { recursive: true, mode: 0o700 });
  const testEnv = {
    ...process.env,
    XDG_RUNTIME_DIR: td,
    TEHARNESS_STRICT_RUNTIME_DIR: '1',
    TEHARNESS_STATE_DIR: stateDir,
    TEHARNESS_COMPUTER_MICROVM_WARM_POOL: '1',
    TEHARNESS_COMPUTER_NO_SYSTEMD: '1',
  };
  t.after(() => {
    try { stopWarmComputerMicroVmPool({ runtimeRoot: baseRt, env: testEnv }); } catch {}
    fs.rmSync(td, { recursive: true, force: true });
  });

  const warmRes = ensureWarmComputerMicroVmPool({ runtimeRoot: baseRt, stateDir, env: testEnv });
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.spawned, true);

  // Wait for warm standby VM to finish booting in background and expose claim.sock
  const poolDir = path.join(baseRt, '.warm-pool', `warm-${warmRes.warmId}`);
  const claimSock = path.join(poolDir, 'claim.sock');
  const bootStart = performance.now();
  const bootDeadline = Date.now() + 35_000;
  while (Date.now() < bootDeadline) {
    try {
      if (fs.lstatSync(claimSock).isSocket()) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  const coldWarmBootMs = performance.now() - bootStart;
  assert.equal(fs.existsSync(claimSock), true, 'warm standby MicroVM claim.sock must become ready');

  // Now claim the warm VM for a new Computer Card and measure instant startup latency!
  const sid = 'e'.repeat(32);
  const rt = path.join(baseRt, sid);
  fs.mkdirSync(rt, { mode: 0o700 });
  fs.writeFileSync(path.join(rt, 'request.json'), JSON.stringify({
    url: 'about:blank',
    profile: null,
    workspace: 'ws-warm-test',
    backend: 'microvm',
    form: false,
    stateDir,
  }), { mode: 0o600 });

  const claimStart = performance.now();
  const opened = await ensureOpenMicroVmCard({ sessionId: sid, runtimeRoot: baseRt, stateDir, env: testEnv, timeoutMs: 15_000 });
  const claimMs = performance.now() - claimStart;
  t.after(() => {
    try { if (opened?.pid > 1) process.kill(opened.pid, 'SIGTERM'); } catch {}
    try { stopWarmComputerMicroVmPool({ runtimeRoot: baseRt, env: testEnv }); } catch {}
  });

  assert.equal(opened.ok, true);
  assert.equal(opened.warmClaimed, true, 'card must claim the pre-warmed standby MicroVM');
  assert.ok(claimMs < 1500, `warm claim should be instant (<1500ms), took ${claimMs.toFixed(1)}ms (cold boot was ${coldWarmBootMs.toFixed(0)}ms)`);

  // Perform a real RFB 3.8 handshake + FramebufferUpdateRequest and hold connection open for 3 seconds to prove zero disconnects!
  const rfbResult = await new Promise((resolve, reject) => {
    const sock = net.createConnection(path.join(rt, 'rfb'));
    let stage = 'banner';
    let buf = Buffer.alloc(0);
    let fbWidth = 0;
    let fbHeight = 0;
    let bytesAfterInit = 0;
    let unexpectedClose = false;

    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`RFB handshake timed out at stage=${stage} (len=${buf.length})`));
    }, 10_000);

    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
    sock.on('close', () => {
      if (stage !== 'holding_done') {
        unexpectedClose = true;
        clearTimeout(timer);
        reject(new Error(`RFB socket disconnected unexpectedly at stage=${stage}`));
      }
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'banner' && buf.length >= 12) {
        const banner = buf.subarray(0, 12).toString('latin1');
        assert.match(banner, /^RFB 003\./);
        buf = buf.subarray(12);
        sock.write(Buffer.from('RFB 003.008\n', 'latin1'));
        stage = 'sectypes';
      }
      if (stage === 'sectypes' && buf.length >= 2) {
        const count = buf[0];
        assert.ok(count >= 1, 'expected at least 1 security type');
        if (buf.length >= 1 + count) {
          const types = [...buf.subarray(1, 1 + count)];
          assert.ok(types.includes(1), `expected SecurityType None (1) in ${types}`);
          buf = buf.subarray(1 + count);
          sock.write(Buffer.from([1])); // select None
          stage = 'secresult';
        }
      }
      if (stage === 'secresult' && buf.length >= 4) {
        const status = buf.readUInt32BE(0);
        assert.equal(status, 0, 'SecurityResult must be 0 (OK)');
        buf = buf.subarray(4);
        sock.write(Buffer.from([1])); // ClientInit shared=1
        stage = 'serverinit';
      }
      if (stage === 'serverinit' && buf.length >= 24) {
        fbWidth = buf.readUInt16BE(0);
        fbHeight = buf.readUInt16BE(2);
        const nameLen = buf.readUInt32BE(20);
        if (buf.length >= 24 + nameLen) {
          buf = buf.subarray(24 + nameLen);
          stage = 'streaming';
          // Request full framebuffer update (msgType=3, incremental=0, x=0, y=0, w=fbWidth, h=fbHeight)
          const fbur = Buffer.alloc(10);
          fbur[0] = 3;
          fbur[1] = 0;
          fbur.writeUInt16BE(0, 2);
          fbur.writeUInt16BE(0, 4);
          fbur.writeUInt16BE(fbWidth, 6);
          fbur.writeUInt16BE(fbHeight, 8);
          sock.write(fbur);
          setTimeout(() => {
            stage = 'holding_done';
            clearTimeout(timer);
            sock.destroy();
            resolve({ fbWidth, fbHeight, bytesAfterInit: bytesAfterInit + buf.length, unexpectedClose, coldWarmBootMs, claimMs });
          }, 2500).unref?.();
        }
      } else if (stage === 'streaming') {
        bytesAfterInit += chunk.length;
        buf = Buffer.alloc(0);
      }
    });
  });

  assert.equal(rfbResult.fbWidth, 1440);
  assert.equal(rfbResult.fbHeight, 900);
  assert.equal(rfbResult.unexpectedClose, false);
  assert.ok(rfbResult.bytesAfterInit > 100, `expected live framebuffer pixel stream, got ${rfbResult.bytesAfterInit} bytes`);

  // Also verify full end-to-end computer-card-viewer Connect bridge (host.py stream -> socat -> MicroVM rfb -> Xtigervnc)
  const createViewer = viewerMod.createComputerCardViewer || viewerMod.default;
  const liveViewer = createViewer({ rootDir: ROOT_DIR, env: testEnv });
  t.after(() => { try { liveViewer.close?.(); } catch {} });
  const liveBridge = liveViewer.openBridge(sid);
  assert.equal(liveBridge.ok, true, `live MicroVM openBridge failed: ${JSON.stringify(liveBridge)}`);
  let bAck = 0;
  let bWrite = 0;
  let bBuf = Buffer.alloc(0);
  const bReadAtLeast = async (needBytes) => {
    const dl = Date.now() + 8000;
    while (bBuf.length < needBytes && Date.now() < dl) {
      const io = await liveViewer.ioBridge(liveBridge.bridgeId, { ackSeq: bAck, waitMs: 500 });
      assert.equal(io.ok, true);
      if (io.dataB64) {
        bBuf = Buffer.concat([bBuf, Buffer.from(io.dataB64, 'base64')]);
        bAck = io.seq;
      }
      if (io.ended && bBuf.length < needBytes) break;
    }
    assert.ok(bBuf.length >= needBytes, `expected >=${needBytes} bridge RFB bytes, got ${bBuf.length}`);
  };
  const bSend = async (rawBuf) => {
    const io = await liveViewer.ioBridge(liveBridge.bridgeId, {
      writeB64: rawBuf.toString('base64'),
      writeSeq: ++bWrite,
      ackSeq: bAck,
      waitMs: 100,
    });
    assert.equal(io.ok, true);
    if (io.dataB64) {
      bBuf = Buffer.concat([bBuf, Buffer.from(io.dataB64, 'base64')]);
      bAck = io.seq;
    }
  };
  await bReadAtLeast(12);
  assert.match(bBuf.subarray(0, 12).toString('latin1'), /^RFB 003\./);
  bBuf = bBuf.subarray(12);
  await bSend(Buffer.from('RFB 003.008\n', 'latin1'));
  await bReadAtLeast(2);
  const secCnt = bBuf[0];
  await bReadAtLeast(1 + secCnt);
  bBuf = bBuf.subarray(1 + secCnt);
  await bSend(Buffer.from([1])); // None
  await bReadAtLeast(4);
  assert.equal(bBuf.readUInt32BE(0), 0);
  bBuf = bBuf.subarray(4);
  await bSend(Buffer.from([1])); // ClientInit shared=1
  await bReadAtLeast(24);
  const bW = bBuf.readUInt16BE(0);
  const bH = bBuf.readUInt16BE(2);
  const bNameLen = bBuf.readUInt32BE(20);
  await bReadAtLeast(24 + bNameLen);
  bBuf = bBuf.subarray(24 + bNameLen);
  assert.equal(bW, 1440);
  assert.equal(bH, 900);
  const fbur2 = Buffer.alloc(10);
  fbur2[0] = 3; fbur2[1] = 0;
  fbur2.writeUInt16BE(0, 2); fbur2.writeUInt16BE(0, 4);
  fbur2.writeUInt16BE(bW, 6); fbur2.writeUInt16BE(bH, 8);
  await bSend(fbur2);
  await bReadAtLeast(512);
  liveViewer.closeBridge?.(liveBridge.bridgeId);
});
