/** Angriffe auf den Proxy, die mit wenig Aufwand viel Schaden anrichten würden. Jeder Test hier hat einmal einen gelungenen Angriff gezeigt. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test as run } from 'node:test';
import type { Config } from '../src/config';

// ws ist CommonJS und holt sich node-Module mit require; das gebündelte ES-Modul hat keins. Deshalb erst setzen, dann laden.
(globalThis as any).require ??= createRequire(import.meta.url);
const { default: WebSocket } = await import('ws');
const { Rate, config, memoryOf } = await import('../src/config');
const { startProxy } = await import('../src/server');
const { Store } = await import('../src/store');
const { createRelay } = await import('@werkbank/remote/relay-client');
const { accessProof, createIdentity, idFromBytes, signFor, spkiOf } = await import('@werkbank/remote/identity');
const { CLOSE, LOGIN_PURPOSE } = await import('@werkbank/remote/protocol');
const { PUBLIC_CODE } = await import('@werkbank/remote/types');

const test = (name: string, f: () => Promise<void>): unknown => run(name, { timeout: 40_000 }, f);
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => unknown, ms = 10_000): Promise<void> { for (const end = performance.now() + ms; !(await ok()); await wait(5)) if (performance.now() > end) assert.fail('Nicht eingetreten: ' + what); }
const cleanup: (() => unknown)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const folder = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sicher-')); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
const ids = (n: number): string[] => Array.from({ length: n }, () => idFromBytes(randomBytes(32)));

async function proxy(extra: Partial<Config> = {}, data = folder()) {
  const p = await startProxy({ ...config({ PORT: '0', DATEN_ORDNER: data }, data), log: () => {}, loginsPerMinute: 1000, ...extra });
  cleanup.push(() => p.close());
  return { ...p, data, at: `127.0.0.1:${p.port}` };
}
/** Meldet sich an wie eine Werkbank, tut danach aber, was der Test will. from = Adresse, wie der Webserver davor sie nennt */
async function login(at: string, from = '', me = createIdentity(), code = '') {
  const ws = new WebSocket(`ws://${at}/geraet`, { headers: from ? { 'X-Forwarded-For': from } : {} }), got: any[] = [], out = { ws, got, me, id: me.id, closed: 0, say: (m: unknown) => ws.send(JSON.stringify(m)), last: (t: string) => got.findLast((m) => m.t === t) };
  cleanup.push(() => ws.terminate());
  ws.on('message', (d) => got.push(JSON.parse(String(d)))).on('error', () => {}).on('close', (c) => { out.closed = c; });
  await until('Frage', () => got[0] || out.closed); if (out.closed) return out;
  out.say({ t: 'anmeldung', v: 1, id: me.id, host: at, spki: spkiOf(me.cert).toString('base64url'), sig: signFor(me, LOGIN_PURPOSE, [at, got[0].nonce, me.id]).toString('base64url'), ...(code ? { zugang: accessProof(code, at, got[0].nonce, me.id).toString('base64url') } : {}) });
  await until('Willkommen', () => out.last('willkommen') || out.closed);
  return out;
}

/* ---------------------------------------------------------------- Proxy */

test('Eine Nachricht in Paketen zu je einem Byte: Der Proxy legt auf, statt für jedes Byte ein halbes Kilobyte zu belegen', async () => {
  const p = await proxy(), s = net.connect(p.port, '127.0.0.1').setNoDelay(true).on('error', () => {}).resume(); let shut = false, sent = 0;
  cleanup.push(() => s.destroy()); s.on('close', () => { shut = true; });
  s.write(`GET /geraet HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`);
  await until('angenommen', () => p.stats().sockets === 1);
  const head = Buffer.alloc(14); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(90_000n, 2); s.write(head); // angekündigt sind 90.000 Byte, fertig wird es nie
  for (; sent < 12_000 && !shut; sent++) { s.write('x'); await new Promise((r) => setImmediate(r)); }
  assert.ok(shut, `nach ${sent} Krümeln noch offen`);
});

test('Wer fragt und die Antworten nie abholt, fliegt hinaus, bevor sie sich im Proxy stapeln', async () => {
  const p = await proxy({ newDevicesPerIp: 100 }), lazy = await login(p.at), friends = await Promise.all(Array.from({ length: 60 }, () => login(p.at)));
  for (const f of friends) f.say({ t: 'erlaubt', ids: [lazy.id] });
  lazy.say({ t: 'erlaubt', ids: friends.map((f) => f.id) }); await until('alle da', () => friends.every((f) => f.last('anwesend')?.da || f.last('da')?.ids.length));
  lazy.ws.pause();
  // Einen Teil der Antworten schluckt der Puffer des Betriebssystems
  for (let i = 0; i < 590; i++) lazy.say({ t: 'erlaubt', ids: friends.map((f) => f.id) });
  await until('weg', () => p.stats().devices === friends.length);
  assert.ok(friends.every((f) => !f.closed), 'die anderen merken nichts außer, dass es weg ist');
});

test('Erfundene Kennungen füllen weder Platte noch Speicher, und wer schon da ist, merkt davon nichts', async () => {
  const p = await proxy({ hops: 1, newIdsPerIp: 1500, ids: 4000 } as Partial<Config>), old = await login(p.at, '9.9.9.9'), friend = ids(1);
  old.say({ t: 'erlaubt', ids: friend }); await until('Liste', () => old.last('da'));
  const one = await login(p.at, '1.1.1.1'); one.say({ t: 'erlaubt', ids: ids(1000) }); await until('angenommen', () => one.last('da'));
  one.say({ t: 'erlaubt', ids: ids(1000) }); await until('zu viel von einer Adresse', () => one.closed === CLOSE.limit);
  for (const ip of ['2.2.2.2', '3.3.3.3', '5.5.5.5']) { const x = await login(p.at, ip); x.say({ t: 'erlaubt', ids: ids(1000) }); await until('angenommen', () => x.last('da')); }
  const last = await login(p.at, '4.4.4.4'); last.say({ t: 'erlaubt', ids: ids(1000) }); await until('insgesamt zu viel', () => last.closed === CLOSE.limit);
  // Wer nichts Neues will, kommt weiter herein, auch über eine Adresse, die ihr Maß schon voll hat
  const again = await login(p.at, '1.1.1.1', old.me); again.say({ t: 'erlaubt', ids: friend }); await until('wie immer', () => again.last('da')); await wait(50); assert.equal(again.closed, 0);
});

test('Ein IPv6-Netz hat 65.536 Anschlüsse: Neue Geräte zählen je Netz, nicht je Anschluss', async () => {
  const p = await proxy({ hops: 1, newDevicesPerIp: 2 }), codes: number[] = [];
  for (const ip of ['2001:db8:7:1::1', '2001:db8:7:2::1', '2001:db8:7:3::1', '2001:db8:8:1::1']) { const x = await login(p.at, ip); x.say({ t: 'erlaubt', ids: ids(1) }); await until('Antwort', () => x.last('da') || x.closed); codes.push(x.closed); }
  assert.deepEqual(codes, [0, 0, CLOSE.limit, 0]);
});

test('Wer ununterbrochen schreiben lässt, hält die Einladungen der anderen nicht auf', async () => {
  const s = new Store(folder(), () => {}), noisy = Array.from({ length: 3 }, () => s.add(ids(1)[0])), good = s.add(ids(1)[0]); let on = true;
  for (const r of noisy) for (const x of ids(300)) r.allow.add(x);
  const loop = (): void => { if (!on) return; for (const r of noisy) void s.save(r); setImmediate(loop); };
  loop(); await wait(50);
  const t = Date.now(), done = await Promise.race([s.putInvite(good, 'a'.repeat(32), Date.now() + 60_000).then(() => true), wait(5000).then(() => false)]);
  on = false; assert.ok(done, 'die Einladung war nach 5 s noch nicht bestätigt'); assert.ok(Date.now() - t < 4000); await s.close();
});

test('Eine Gegenstelle allein kann ein Gerät nicht für alle anderen besetzen', async () => {
  const p = await proxy({ linesPerDevice: 60, pickup: 5000 }), [me, bad, friend] = [await login(p.at), await login(p.at), await login(p.at)];
  me.say({ t: 'erlaubt', ids: [bad.id, friend.id] }); bad.say({ t: 'erlaubt', ids: [me.id] }); friend.say({ t: 'erlaubt', ids: [me.id] });
  await until('alle da', () => bad.last('anwesend')?.da || bad.last('da')?.ids.length); await until('auch der Freund', () => friend.last('anwesend')?.da || friend.last('da')?.ids.length);
  for (let n = 1; n <= 80; n++) bad.say({ t: 'waehlen', n, id: me.id });
  await until('Antworten', () => bad.got.filter((m) => m.t === 'leitung' || m.t === 'fehler').length === 80);
  friend.say({ t: 'waehlen', n: 1, id: me.id }); await until('Antwort', () => friend.last('leitung') || friend.last('fehler'));
  assert.equal(friend.last('fehler'), undefined, 'kein Platz mehr für den Freund');
});

/* ---------------------------------------------------------------- Zugangscode */

const CODE = 'Werkstatt-7319!';
/** Anmeldung von Hand: liefert den Grund, mit dem der Proxy auflegt, oder 0 bei „willkommen“ */
async function enter(at: string, zugang: (nonce: string, id: string) => string | undefined, from = '10.0.0.1'): Promise<number> {
  const me = createIdentity(), ws = new WebSocket(`ws://${at}/geraet`, { headers: { 'X-Forwarded-For': from } }); cleanup.push(() => ws.terminate());
  return new Promise((ok) => ws.on('error', () => {}).on('close', ok).on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.t === 'willkommen') ok(0); else if (m.t === 'frage') ws.send(JSON.stringify({ t: 'anmeldung', v: 1, id: me.id, host: at, spki: spkiOf(me.cert).toString('base64url'), sig: signFor(me, LOGIN_PURPOSE, [at, m.nonce, me.id]).toString('base64url'), zugang: zugang(m.nonce, me.id) }));
  }));
}
const proof = (code: string, at: string) => (nonce: string, id: string): string => accessProof(code, at, nonce, id).toString('base64url');

test('Zugangscode: Hinein kommt nur, wer ihn kennt, und nur mit einem Beweis für genau diese Anmeldung', async () => {
  const p = await proxy({ codes: [CODE, 'der-alte-gilt-noch'], hops: 1 }), other = randomBytes(32).toString('base64url');
  assert.equal(await enter(p.at, proof(CODE, p.at)), 0);
  assert.equal(await enter(p.at, proof('der-alte-gilt-noch', p.at)), 0);
  assert.equal(await enter(p.at, () => undefined), CLOSE.access, 'ohne Code');
  assert.equal(await enter(p.at, proof('Werkstatt-7318!', p.at)), CLOSE.access, 'falscher Code');
  assert.equal(await enter(p.at, (_n, id) => accessProof(CODE, p.at, other, id).toString('base64url')), CLOSE.access, 'Beweis für eine andere Frage');
  assert.equal(await enter(p.at, (n) => accessProof(CODE, p.at, n, ids(1)[0]).toString('base64url')), CLOSE.access, 'Beweis eines anderen Geräts');
  assert.equal(await enter(p.at, (n, id) => accessProof(CODE, 'boese.example', n, id).toString('base64url')), CLOSE.access, 'Beweis für einen anderen Proxy');
  assert.equal(await enter(p.at, () => CODE), CLOSE.protocol, 'der Code selbst ist kein Beweis');
});

test('Zugangscode: Durchprobieren ist nach zehn Versuchen zu Ende, auch für den richtigen, und trifft nur diese Adresse', async () => {
  const p = await proxy({ codes: [CODE], hops: 1 });
  for (let i = 0; i < 10; i++) assert.equal(await enter(p.at, proof('geraten-' + i, p.at), '10.0.0.7'), CLOSE.access);
  assert.equal(await enter(p.at, proof(CODE, p.at), '10.0.0.7'), CLOSE.limit);
  assert.equal(await enter(p.at, proof(CODE, p.at), '10.0.0.8'), 0);
});

test('Zugangscode: Die App sagt, ob er fehlt oder falsch ist, und ein unbrauchbarer lässt den Proxy nicht offen starten', async () => {
  const p = await proxy({ codes: [CODE] });
  const say = async (code?: string) => { const r = createRelay(`http://${p.at}`, createIdentity(), { status() {}, line() {}, presence() {}, removed: () => true }, {}, code); cleanup.push(() => r.close()); await until('Status', () => r.status !== 'verbindet'); return [r.status, (r.error as { k: string } | undefined)?.k]; };
  assert.deepEqual(await say(), ['offline', 'remote.relayCodeNeeded']);
  assert.deepEqual(await say('ganz-falsch'), ['offline', 'remote.relayCodeWrong']);
  assert.deepEqual(await say(CODE), ['verbunden', undefined]);
  const read = (ZUGANGSCODE: string) => config({ ZUGANGSCODE }, '').codes;
  assert.deepEqual(read(''), []); assert.deepEqual(read(' erster-code , zweiter-code '), ['erster-code', 'zweiter-code']);
  for (const bad of ['kurz', 'mit leerzeichen', 'erster-code,kurz', 'schlüssel-übung']) assert.throws(() => read(bad), /ZUGANGSCODE/);
});

/* ---------------------------------------------------------------- Offen für alle */

const HOPS = { hops: 1 }, TODAY = Math.floor(Date.now() / 86_400_000);
type Dev = Awaited<ReturnType<typeof login>>;
/** Zwei gekoppelte Geräte, jedes an seiner Adresse */
async function couple(at: string, fa: string, fb: string, a = createIdentity(), b = createIdentity()): Promise<[Dev, Dev]> {
  const x = await login(at, fa, a), y = await login(at, fb, b);
  x.say({ t: 'erlaubt', ids: [y.id] }); y.say({ t: 'erlaubt', ids: [x.id] }); await until('beide da', () => x.last('da')?.ids.length || x.last('anwesend')?.da || x.closed || y.closed);
  return [x, y];
}
/** Eine Leitung zwischen beiden. push schickt so viele Stücke zu je size Byte, bis der Proxy auflegt, und liefert, wie viele drüben ankamen */
async function cable(at: string, a: Dev, b: Dev, fa: string, fb: string) {
  const n = a.got.length + 1; a.say({ t: 'waehlen', n, id: b.id }); await until('Antwort', () => a.closed || (a.got.some((m) => m.n === n) && (a.last('fehler')?.n === n || b.last('anruf'))));
  if (a.closed || a.last('fehler')?.n === n) return undefined;
  const open = (key: string, from: string) => { const ws = new WebSocket(`ws://${at}/leitung/${key}`, { headers: { 'X-Forwarded-For': from } }), o = { ws, closed: 0, status: 0, go: false, bytes: 0 }; cleanup.push(() => ws.terminate()); ws.on('error', () => {}).on('close', (c) => { o.closed = c; }).on('unexpected-response', (_q, r) => { o.status = r.statusCode!; ws.terminate(); }).on('message', (d: Buffer, bin) => { if (bin) o.bytes += d.length; else o.go = true; }); return o; };
  const x = open(a.last('leitung').key, fa), y = open(b.last('anruf').key, fb); await until('Leitung', () => (x.go && y.go) || x.closed || y.closed);
  const push = async (count: number, size: number): Promise<number> => { const before = y.bytes; for (let i = 1; i <= count && !x.closed; i++) { x.ws.send(Buffer.alloc(size)); await until('angekommen', () => y.bytes - before >= i * size || x.closed); } return (y.bytes - before) / size; };
  return { x, y, push };
}
/** Ein Datenordner, in dem zwei Geräte seit gestern gekoppelt sind */
async function longAgo(data: string, a = createIdentity(), b = createIdentity()) {
  const s = new Store(data, () => {}); for (const [x, y] of [[a, b], [b, a]]) { const r = s.add(x.id); r.allow.add(y.id); r.since = r.seen = TODAY - 1; void s.save(r); }
  await s.close(); return [a, b] as const;
}

test('Tagesmenge je Adresse: Viele Geräte an einem Anschluss teilen sich eine, auch über die Netze eines IPv6-Anschlusses, und andere merken nichts', async () => {
  const p = await proxy({ ...HOPS, bytesPerIp: 300_000 }), other = await couple(p.at, '7.7.7.7', '8.8.8.8'), line = (await cable(p.at, ...other, '7.7.7.7', '8.8.8.8'))!; let sent = 0;
  for (let i = 1; i <= 4; i++) {
    const [fa, fb] = [`2001:db8:7:${i}::1`, `3.3.3.${i}`], [a, b] = await couple(p.at, fa, fb), l = a.closed ? undefined : await cable(p.at, a, b, fa, fb);
    if (l) sent += await l.push(12, 10_000);
    if (i === 4) { assert.ok(sent >= 29 && sent <= 30, `${sent * 10} KB gingen durch`); await until('Steuerverbindung zu, damit die Werkbank den Grund nennt', () => a.closed === CLOSE.limit); }
  }
  assert.equal((await login(p.at, '2001:db8:7:9::1')).closed, CLOSE.limit, 'auch ein neues Gerät dort nicht');
  assert.equal(await line.push(12, 10_000), 12); assert.equal(other[0].closed, 0);
});

test('Tagesmenge insgesamt: Je mehr weg ist, desto weniger bekommt jede Adresse, und das letzte Fünftel gehört Geräten, die schon länger gekoppelt sind', async () => {
  const data = folder(), old = await longAgo(data), p = await proxy({ ...HOPS, bytesTotal: 1_000_000, bytesPerIp: 400_000 }, data), got: number[] = [];
  for (let i = 1; i <= 24 && !(got[0] >= 110); i++) {
    const [fa, fb] = [`1.1.1.${i}`, `2.2.2.${i}`], [a, b] = await couple(p.at, fa, fb), l = a.closed || b.closed ? undefined : await cable(p.at, a, b, fa, fb);
    got.push(l ? await l.push(200, 2000) : 0);
  }
  assert.ok(got[0] > 90 && got[0] < 110, `die erste ${got[0]}`); assert.ok(got[5] >= 15, `auch die sechste noch ${got[5]}`); assert.ok(p.stats().bytes <= 802_000, `Fremde verbrauchten ${p.stats().bytes}`);
  const [a, b] = await couple(p.at, '9.9.9.1', '9.9.9.2', ...old), l = (await cable(p.at, a, b, '9.9.9.1', '9.9.9.2'))!;
  assert.ok(await l.push(40, 2000) === 40, 'das Fünftel ist für sie da');
  // Ein Neustart macht nichts davon ungeschehen, und auf der Platte stehen nur Summen
  const used = p.stats().bytes; await p.close();
  const file = fs.readFileSync(path.join(data, 'tage.json'), 'utf8'), day: any = Object.values(JSON.parse(file).tage).at(-1); assert.equal(day.byte, used); assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(file) && !file.includes(a.id.slice(0, 8)), 'keine Adressen und Kennungen');
  const q = await proxy({ ...HOPS, bytesTotal: used, bytesPerIp: 400_000 }, data); assert.equal((await login(q.at, '5.5.5.5')).closed, CLOSE.limit, 'die Menge von heute zählt weiter');
});

test('Ist die Grenze erreicht, sagt die Werkbank es und versucht es von selbst weiter', async () => {
  const p = await proxy({ bytesTotal: 100 }), [a, b] = [createIdentity(), createIdentity()], on = new Set<string>();
  const [r, s] = [[a, b], [b, a]].map(([me, you]) => { const x = createRelay(`http://${p.at}`, me, { status() {}, line: (l) => l.stream.resume(), presence: (id) => on.add(id), removed: () => true }, { first: 50, max: 400 }); cleanup.push(() => x.close()); x.allow([you.id]); return x; });
  await until('beide da', () => on.size === 2);
  const l = await r.dial(b.id); l.stream.write(Buffer.alloc(200));
  for (const x of [r, s]) await until('Grund genannt', () => x.status === 'offline' && (x.error as { k: string } | undefined)?.k === 'remote.relayBusy');
});

test('Plätze: Auch viele Adressen, die alles belegen, sperren niemanden aus, und wer schon länger gekoppelt ist, verliert seinen nicht', async () => {
  const data = folder(), old = await longAgo(data), p = await proxy({ ...HOPS, connections: 100, connectionsPerIp: 20 }, data);
  const good = await couple(p.at, '9.9.9.1', '9.9.9.2', ...old), l = (await cable(p.at, ...good, '9.9.9.1', '9.9.9.2'))!, crowd: Dev[] = [];
  for (let ip = 1; ip <= 8; ip++) for (let i = 0; i < 20; i++) crowd.push(await login(p.at, `1.1.1.${ip}`));
  assert.ok(p.stats().sockets <= 100, `${p.stats().sockets} Verbindungen`);
  const here = Array.from({ length: 8 }, (_, ip) => crowd.slice(ip * 20, ip * 20 + 20).filter((c) => !c.closed).length); assert.ok(Math.min(...here) >= 9, `gleich verteilt: ${here}`);
  // Ein kleiner Haushalt kommt dazu: zwei Geräte und die Leitung zwischen ihnen
  const home = await couple(p.at, '5.5.5.5', '5.5.5.5'), wire = await cable(p.at, ...home, '5.5.5.5', '5.5.5.5'); assert.equal(await wire!.push(3, 1000), 3); assert.deepEqual(home.map((h) => h.closed), [0, 0]);
  assert.equal(await l.push(3, 1000), 3); assert.deepEqual(good.map((g) => g.closed), [0, 0]);
});

test('Mit den Zahlen aus der Compose-Datei passt ein ganz neues Büro hinein: zehn PCs, die alle einander sehen, und zehn Handys mit je zwei PCs hinter einer Adresse', async () => {
  const yaml = fs.readFileSync('sitebin-container-compose.yaml', 'utf8'), env = Object.fromEntries([...yaml.matchAll(/^ +([A-Z_]+): "(\d+)"$/gm)].map((m) => [m[1], m[2]])), { data: _d, port: _p, log: _l, pages: _s, ...cfg } = config(env, '');
  assert.deepEqual([cfg.connections, cfg.connectionsPerIp, cfg.bytesTotal / 1024 ** 3, cfg.bytesPerIp / 1024 ** 3, cfg.hops], [1500, 600, 500, 100, 1]);
  const p = await proxy(cfg), at = '203.0.113.7', pcs = await Promise.all(Array.from({ length: 10 }, () => login(p.at, at))), phones = await Promise.all(Array.from({ length: 10 }, () => login(p.at, at))), mine = (i: number) => [pcs[i], pcs[(i + 1) % 10]];
  pcs.forEach((d, i) => d.say({ t: 'erlaubt', ids: [...pcs.filter((x) => x !== d), ...phones.filter((_, k) => mine(k).includes(pcs[i]))].map((x) => x.id) })); phones.forEach((d, i) => d.say({ t: 'erlaubt', ids: mine(i).map((x) => x.id) }));
  await until('alle da', () => [...pcs, ...phones].every((d) => d.last('da'))); await wait(100);
  const lines = []; for (const a of pcs) for (const b of pcs) if (a !== b) lines.push(await cable(p.at, a, b, at, at)); for (const [i, d] of phones.entries()) for (const pc of mine(i)) lines.push(await cable(p.at, d, pc, at, at));
  assert.equal(p.stats().sockets, 240); assert.equal(p.stats().lines, 110); assert.ok(lines.every((l) => l && !l.x.closed && !l.y.closed)); assert.ok([...pcs, ...phones].every((d) => !d.closed));
});

test('Plätze: Neue Geräte behalten ihr Fünftel auch dann, wenn Bekannte sonst alles belegen', async () => {
  const data = folder(), known: [ReturnType<typeof createIdentity>, ReturnType<typeof createIdentity>][] = []; for (let i = 0; i < 10; i++) known.push([...await longAgo(data)]);
  const p = await proxy({ ...HOPS, connections: 20, connectionsPerIp: 18 }, data), all: Dev[] = [];
  for (const [a, b] of known) all.push(await login(p.at, '4.4.4.1', a), await login(p.at, '4.4.4.2', b));
  assert.equal(all.filter((d) => !d.closed).length, 18);
  const fresh = [await login(p.at, '5.5.5.5'), await login(p.at, '6.6.6.6'), await login(p.at, '7.7.7.7'), await login(p.at, '8.8.8.8')]; await wait(50); assert.deepEqual(fresh.map((f) => f.closed), [0, 0, 0, 0]);
  assert.equal((await login(p.at, '9.9.9.9')).closed, CLOSE.limit); await wait(50); assert.equal(all.filter((d) => !d.closed).length, 14);
});

test('Wer nur anklopft und sich nie anmeldet, belegt keinen Platz eines anderen', async () => {
  const p = await proxy({ ...HOPS, connections: 60, connectionsPerIp: 30 }), knock = (from: string) => { const ws = new WebSocket(`ws://${p.at}/geraet`, { headers: { 'X-Forwarded-For': from } }); cleanup.push(() => ws.terminate()); ws.on('error', () => {}); };
  const here = await couple(p.at, '9.9.9.1', '9.9.9.2');
  for (let ip = 1; ip <= 5; ip++) for (let i = 0; i < 25; i++) knock(`1.1.1.${ip}`);
  await wait(1200); const late = await login(p.at, '5.5.5.5'); assert.ok(late.last('willkommen') && !late.closed); assert.deepEqual(here.map((h) => h.closed), [0, 0]);
});

test('Tausend bestellte Seiten, die niemand abholt, halten keine Werkbank draußen und belegen keinen Speicher', async () => {
  const pages = folder(); fs.writeFileSync(path.join(pages, 'bild.png'), Buffer.alloc(300_000, 1));
  const p = await proxy({ connections: 60, pages }), before = process.memoryUsage().arrayBuffers;
  for (let i = 0; i < 400; i++) { const s = net.connect(p.port, '127.0.0.1').on('error', () => {}); s.pause(); s.write('GET /bild.png HTTP/1.1\r\nHost: x\r\n\r\n'.repeat(4)); cleanup.push(() => s.destroy()); if (i % 50 === 49) await new Promise((r) => s.once('connect', r)); } // in Schüben, mehr auf einmal weist Windows selbst ab
  await wait(500); const me = await login(p.at); assert.ok(me.last('willkommen') && !me.closed);
  const more = process.memoryUsage().arrayBuffers - before; assert.ok(more < 20e6, `${Math.round(more / 1e6)} MB`);
});

test('Die Geräte einer Adresse können den Proxy nicht gemeinsam mit langen Listen und Einladungen beschäftigen', async () => {
  const p = await proxy(HOPS), list = ids(1)[0], many = await Promise.all(Array.from({ length: 5 }, () => login(p.at, '1.1.1.1'))), other = await login(p.at, '2.2.2.2');
  for (const d of many) for (let i = 0; i < 40; i++) d.say({ t: 'erlaubt', ids: Array(1000).fill(d.id) });
  await until('zu viel gesagt', () => many.filter((d) => d.closed === CLOSE.limit).length >= 3); const read = many.reduce((n, d) => n + d.got.filter((m) => m.t === 'da').length, 0); assert.ok(read < 80, `${read} Listen gelesen`);
  const writer = await login(p.at, '3.3.3.3'); for (let n = 0; n < 200; n++) writer.say({ t: 'einladung', n, invite: 'e'.repeat(20), ttl: 60_000 }); await until('zu viele Einladungen', () => writer.closed === CLOSE.limit);
  other.say({ t: 'erlaubt', ids: [list] }); await until('Unbeteiligte merken nichts', () => other.last('da')); assert.equal(other.closed, 0);
});

test('Abweisungen füllen das Protokoll nicht: Einzeln steht nur eine Handvoll da', async () => {
  const log: string[] = [], p = await proxy({ log: (l) => log.push(l) });
  for (let i = 0; i < 60; i++) { const ws = new WebSocket(`ws://${p.at}/geraet`), me = createIdentity(); cleanup.push(() => ws.terminate()); let shut = false; ws.on('close', () => { shut = true; }).on('message', () => ws.send(JSON.stringify({ t: 'anmeldung', v: 1, id: me.id, host: p.at, spki: spkiOf(me.cert).toString('base64url'), sig: 'A'.repeat(86) }))); await until('abgewiesen', () => shut); }
  assert.ok(log.length < 15, `${log.length} Zeilen`);
});

test('Volle Ablage: Wer weg ist, macht Platz, zuerst wer mit niemandem gekoppelt ist. Neue kommen weiter hinein', async () => {
  const data = folder(), [a, b] = await longAgo(data), p = await proxy({ ...HOPS, devices: 6, ids: 2500 }, data), junk: Dev[] = [];
  for (let i = 1; i <= 4; i++) { const x = await login(p.at, `1.1.1.${i}`); x.say({ t: 'erlaubt', ids: ids(600) }); await until('angenommen', () => x.last('da')); junk.push(x); }
  for (const x of junk) x.ws.close(); await until('Müll ist weg', () => p.stats().devices === 0);
  const [x, y] = await couple(p.at, '5.5.5.5', '6.6.6.6'); assert.deepEqual([x.closed, y.closed], [0, 0], 'trotz voller Geräteliste'); assert.ok(x.last('da')?.ids.length || x.last('anwesend')?.da);
  x.say({ t: 'erlaubt', ids: [y.id, ...ids(400)] }); y.say({ t: 'erlaubt', ids: [x.id, ...ids(400)] }); await wait(200); assert.deepEqual([x.closed, y.closed], [0, 0], 'trotz voller Kennungsliste');
  const files = fs.readdirSync(path.join(data, 'geraete')); for (const id of [a.id, b.id, x.id, y.id]) assert.ok(files.includes(id + '.json'));
});

test('Wer nur einmal über eine Einladung da war, bleibt nicht bis Mitternacht im Speicher', async () => {
  const p = await proxy({ ...HOPS, beat: 100, triesPerInvite: 100 }), host = await login(p.at, '1.1.1.1'), invite = randomBytes(16).toString('hex'); host.say({ t: 'einladung', n: 1, invite, ttl: 60_000 }); await until('offen', () => host.last('ok'));
  for (let i = 1; i <= 5; i++) {
    const g = await login(p.at, '2.2.2.2'); g.say({ t: 'einladungWaehlen', n: 1, invite }); await until('Anruf', () => g.last('leitung') && host.got.filter((m) => m.t === 'anruf').length === i);
    const [x, y] = [g.last('leitung').key, host.last('anruf').key].map((key) => { const ws = new WebSocket(`ws://${p.at}/leitung/${key}`); cleanup.push(() => ws.terminate()); ws.on('error', () => {}); return ws; });
    let got = 0; y.on('message', () => got++); await new Promise((r) => x.once('message', r)); x.send(Buffer.alloc(10)); await until('Daten', () => got === 2); g.ws.close(); x.close();
  }
  await wait(400); assert.ok(p.stats().counted <= 1, `${p.stats().counted} Geräte gemerkt`);
});

test('Ohne Zugangscode kommt auch hinein, wer noch einen gespeichert hat', async () => {
  const p = await proxy(), r = createRelay(`http://${p.at}`, createIdentity(), { status() {}, line() {}, presence() {}, removed: () => true }, {}, CODE); cleanup.push(() => r.close());
  await until('Status', () => r.status !== 'verbindet'); assert.deepEqual([r.status, r.error], ['verbunden', undefined]);
});

test('Eine Adresse für sehr viele Handys: Alte Fassungen nach einem Wechsel des Codes sind kein Durchprobieren, und wer hier bekannt ist, kommt auch neben einem Rater hinein', async () => {
  const data = folder(), all: ReturnType<typeof createIdentity>[] = []; for (let i = 0; i < 8; i++) all.push(...await longAgo(data));
  const p = await proxy({ ...HOPS, codes: ['oeffentlich-2', CODE] }, data), at = '100.64.0.1';
  for (const me of all.slice(2)) assert.equal((await login(p.at, at, me, 'oeffentlich-1')).closed, CLOSE.access);
  assert.ok((await login(p.at, at, createIdentity(), 'oeffentlich-2')).last('willkommen'), 'ein ganz neues Gerät dort');
  for (let i = 0; i < 10; i++) assert.equal((await login(p.at, at, createIdentity(), 'geraten-' + i)).closed, CLOSE.access);
  assert.equal((await login(p.at, at, createIdentity(), 'oeffentlich-2')).closed, CLOSE.limit, 'Neue warten den Rest der Minute');
  assert.ok((await login(p.at, at, all[0], CODE)).last('willkommen')); assert.ok((await login(p.at, at, all[1], 'oeffentlich-2')).last('willkommen')); assert.equal((await login(p.at, at, all[2], 'oeffentlich-1')).closed, CLOSE.access, 'und die alte Fassung liest weiter, woran es liegt');
  for (let i = 0; i < 9; i++) await login(p.at, at, all[2], 'geraten-' + i); assert.equal((await login(p.at, at, all[2], CODE)).closed, CLOSE.limit, 'raten darf auch ein bekanntes Gerät nicht');
});

test('Öffentlicher und eigener Zugangscode nebeneinander: Wird der öffentliche gewechselt, bleiben die eigenen Geräte drin', async () => {
  const own = createIdentity(), guest = createIdentity(), data = folder(), p = await proxy({ codes: ['oeffentlich-1', CODE] }, data);
  assert.ok((await login(p.at, '', own, CODE)).last('willkommen')); assert.ok((await login(p.at, '', guest, 'oeffentlich-1')).last('willkommen')); await p.close();
  const both = await proxy({ codes: ['oeffentlich-2', 'oeffentlich-1', CODE] }, data); for (const c of ['oeffentlich-1', 'oeffentlich-2', CODE]) assert.ok((await login(both.at, '', createIdentity(), c)).last('willkommen'), 'Übergangszeit: beide'); await both.close();
  const after = await proxy({ codes: ['oeffentlich-2', CODE] }, data); assert.equal((await login(after.at, '', guest, 'oeffentlich-1')).closed, CLOSE.access); assert.ok((await login(after.at, '', own, CODE)).last('willkommen'));
});

test('Ein Gerät mit zwei Leitungen erreicht seine Tagesmenge: Beide gehen zu, und der Proxy läuft weiter', async () => {
  const p = await proxy({ ...HOPS, bytesPerDay: 100_000 }), [a, b] = await couple(p.at, '7.7.7.7', '8.8.8.8');
  const one = (await cable(p.at, a, b, '7.7.7.7', '8.8.8.8'))!, two = (await cable(p.at, a, b, '7.7.7.7', '8.8.8.8'))!;
  await one.push(15, 10_000); await until('Steuerverbindung zu', () => a.closed); await wait(100);
  two.x.ws.send(Buffer.alloc(1000)); await until('zweite Leitung zu', () => two.x.closed); assert.equal(two.x.closed, CLOSE.limit);
  assert.ok((await login(p.at, '9.9.9.9')).last('willkommen'));
});

test('Ein Fehler im Proxy trifft nur die eine Verbindung, steht einmal ohne Kennung im Protokoll und in der Statistik', async () => {
  const log: string[] = [], data = folder(), good = createIdentity(), bad = createIdentity();
  // Das Protokoll selbst wirft, mitten in der Anmeldung: So braucht der Proxy für diesen Test keinen Schalter
  const p = await proxy({ ...HOPS, log: (l) => { if (l.includes('abgewiesen')) throw new Error(`absichtlich ${bad.id} von 10.1.2.3`); log.push(l); } }, data);
  const pair = await couple(p.at, '7.7.7.7', '8.8.8.8', good), l = (await cable(p.at, ...pair, '7.7.7.7', '8.8.8.8'))!; await l.push(2, 1000);
  for (let i = 0; i < 3; i++) {
    const ws = new WebSocket(`ws://${p.at}/geraet`); let shut = 0; cleanup.push(() => ws.terminate());
    ws.on('error', () => {}).on('close', (c) => { shut = c; }).on('message', () => ws.send(JSON.stringify({ t: 'anmeldung', v: 1, id: bad.id, host: p.at, spki: spkiOf(bad.cert).toString('base64url'), sig: 'A'.repeat(86) }))); await until('diese eine ist zu', () => shut);
  }
  assert.equal(await l.push(3, 1000), 3, 'die andere Leitung läuft weiter'); assert.deepEqual(pair.map((d) => d.closed), [0, 0]);
  const said = log.filter((x) => x.includes('absichtlich')); assert.equal(said.length, 1); assert.ok(!said[0].includes(bad.id) && !said[0].includes('10.1.2.3'), said[0]);
  await p.close(); const day: any = Object.values(JSON.parse(fs.readFileSync(path.join(data, 'tage.json'), 'utf8')).tage).at(-1); assert.equal(day.abgewiesen['Fehler im Proxy'], 3);
});

/* ---------------------------------------------------------------- Seiten */

const PASSWORD = 'erfundenes-kennwort-1';
const get = async (at: string, url: string, head: Record<string, string> = {}): Promise<{ status: number; text: string; head: Headers }> => { const r = await fetch(`http://${at}${url}`, { headers: head, redirect: 'manual' }); return { status: r.status, text: await r.text(), head: r.headers }; };
const asks = (from: string, password?: string, proto = 'https'): Record<string, string> => ({ 'X-Forwarded-For': from, 'X-Forwarded-Proto': proto, ...(password === undefined ? {} : { Authorization: 'Basic ' + Buffer.from('egal:' + password).toString('base64') }) });

test('Statistik: nur mit eigenem Kennwort, nur über https, und raten lässt es sich nicht', async () => {
  const none = await proxy(HOPS); assert.equal((await get(none.at, '/statistik', asks('1.1.1.1', PASSWORD))).status, 404, 'ohne Kennwort gibt es die Seite nicht');
  for (const bad of ['zu-kurz', CODE + '-lang']) assert.throws(() => config({ ZUGANGSCODE: CODE + '-lang', STATISTIK_KENNWORT: bad }, ''), /STATISTIK_KENNWORT/);
  const log: string[] = [], p = await proxy({ ...HOPS, password: PASSWORD, log: (l) => log.push(l) });
  const plain = await get(p.at, '/statistik', asks('1.1.1.1', PASSWORD, 'http')); assert.equal(plain.status, 403); assert.equal(plain.head.get('www-authenticate'), null, 'ohne TLS fragt der Browser gar nicht erst');
  assert.equal((await get(p.at, '/statistik', { ...asks('1.1.1.1', PASSWORD), 'X-Forwarded-Proto': 'https, http' })).status, 403, 'es zählt, was der eigene Webserver sagt');
  const first = await get(p.at, '/statistik', asks('1.1.1.1')); assert.equal(first.status, 401); assert.match(first.head.get('www-authenticate')!, /^Basic /); assert.equal(first.head.get('cache-control'), 'no-store');
  for (let i = 0; i < 20; i++) assert.equal((await get(p.at, '/statistik', asks('1.1.1.1'))).status, 401, 'wer noch nichts eingegeben hat, rät nicht');
  assert.equal((await get(p.at, '/statistik?kennwort=' + PASSWORD, asks('1.1.1.1'))).status, 401, 'in der Adresse gilt es nicht');
  assert.equal((await get(p.at, '/statistik', asks('1.1.1.1', PASSWORD))).status, 200);
  for (let i = 0; i < 10; i++) assert.equal((await get(p.at, '/statistik', asks('1.1.1.1', 'geraten-' + i))).status, 401);
  assert.equal((await get(p.at, '/statistik', asks('1.1.1.1', PASSWORD))).status, 429, 'nach zehn falschen hilft auch das richtige nicht');
  const ok = await get(p.at, '/statistik', asks('2.2.2.2', PASSWORD)); assert.equal(ok.status, 200); assert.equal(ok.head.get('cache-control'), 'no-store'); assert.match(ok.head.get('content-security-policy')!, /default-src 'none'/);
  assert.match(ok.text, /Falsches Kennwort für diese Seite<\/th><td>10<\/td><td>10<\/td>/); assert.ok(!log.join('\n').includes('kennwort'), 'kein Kennwort im Protokoll');
  const local = await proxy({ password: PASSWORD }); assert.equal((await get(local.at, '/statistik', { Authorization: asks('', PASSWORD).Authorization })).status, 200, 'am eigenen PC geht es ohne Webserver davor');
});

test('Statistik: heute, gestern, Monate und Anteil stimmen, auch nach einem Neustart. Keine Kennungen, keine Adressen, und /gesund bleibt wie es war', async () => {
  const data = folder(), day = (back: number): string => { const n = new Date(), d = new Date(n.getFullYear(), n.getMonth(), n.getDate() - back); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((x) => String(x).padStart(2, '0')).join('-'); }, GB = 1024 ** 3;
  fs.writeFileSync(path.join(data, 'tage.json'), JSON.stringify({ v: 1, tage: { [day(500)]: { byte: 7 * GB }, [day(1)]: { byte: 3 * GB, geraete: 12, leitungen: 9, abgewiesen: { 'zu viele Anmeldungen': 4, '<b>erfunden</b>': 1 } }, [day(0)]: { byte: 50 * GB, geraete: 2, leitungen: 1, abgewiesen: { 'zu viele Anmeldungen': 2 } } } }));
  const p = await proxy({ ...HOPS, password: PASSWORD, bytesTotal: 200 * GB }, data), [a, b] = await couple(p.at, '7.7.7.7', '8.8.8.8'), l = (await cable(p.at, a, b, '7.7.7.7', '8.8.8.8'))!; assert.equal(await l.push(20, 60_000), 20);
  const { text } = await get(p.at, '/statistik', asks('3.3.3.3', PASSWORD)), said = text.replace(/&nbsp;/g, ' ');
  assert.match(said, /<dt>Heute<\/dt><dd>50 GB<\/dd>/); assert.match(said, /<dt>Yesterday<\/dt><dd>3 GB<\/dd>/); assert.match(said, /50 GB von 200 GB verbraucht, also 25\D/); assert.match(said, /zugleich da: 2 Geräte, 1 Leitung\./);
  assert.match(said, /Zu viele Anmeldungen von einer Adresse<\/th><td>2<\/td><td>6<\/td>/); assert.ok(!text.includes('<b>erfunden'), 'auch ein fremder Text in der Datei wird kein HTML'); assert.match(text, /&#60;b&#62;erfunden/);
  for (const secret of [a.id, b.id, a.id.slice(0, 8), '7.7.7.7', '8.8.8.8', '3.3.3.3', PASSWORD]) assert.ok(!text.includes(secret), secret);
  assert.ok(!/ style=|<script>|onclick/.test(text), 'die Content-Security-Policy ließe es nicht zu');
  const health = await get(p.at, '/gesund'); assert.deepEqual([health.status, health.text], [200, '{"ok":true}']);
});

test('Nur der öffentliche Proxy nennt sich so. Wer selbst einen betreibt, verspricht auf seiner Startseite nichts im Namen der IT-Trail', async () => {
  const site = path.resolve('seiten'), says = async (env: Record<string, string | undefined>): Promise<string> => { const c = config(env, site), p = await proxy({ codes: c.codes, hosts: c.hosts, ours: c.ours, pages: site }); return (await get(p.at, '/')).text; };
  for (const env of [{ ZUGANGSCODE: `${PUBLIC_CODE},${CODE}` }, { ZUGANGSCODE: CODE, HOSTNAMEN: 'werkbank-proxy.ittrail.cloud' }]) { const t = await says(env); assert.match(t, /öffentliche Proxy, den die IT-Trail GmbH betreibt/); assert.match(t, /There is no service guarantee/); }
  for (const env of [{}, { ZUGANGSCODE: CODE, HOSTNAMEN: 'proxy.example.at' }]) { const t = await says(env); assert.match(t, /<h1/); assert.ok(!/öffentliche Proxy|public proxy|nur-ittrail/.test(t)); }
});

test('Ein Fehler beim Bauen einer Seite: Der eine Abruf bekommt 500, alle anderen merken nichts', async () => {
  const log: string[] = [], data = folder(), cfg = { ...config({ PORT: '0', DATEN_ORDNER: data, VERTRAUTER_PROXY: '1', STATISTIK_KENNWORT: PASSWORD }, data), log: (l: string) => log.push(l) }; let broken = false;
  Object.defineProperty(cfg, 'ours', { get: () => { if (broken) throw new Error(`absichtlich ${PASSWORD}-und-noch-mehr von 10.1.2.3`); return false; } });
  const p = await startProxy(cfg as Config), at = `127.0.0.1:${p.port}`; cleanup.push(() => p.close());
  const [a, b] = await couple(at, '7.7.7.7', '8.8.8.8'), l = (await cable(at, a, b, '7.7.7.7', '8.8.8.8'))!; broken = true;
  for (let i = 0; i < 3; i++) { const r = await get(at, '/statistik', asks('3.3.3.3', PASSWORD)); assert.equal(r.status, 500); assert.equal(r.text, 'Fehler im Proxy\n'); }
  assert.equal(await l.push(3, 1000), 3); assert.deepEqual([a.closed, b.closed], [0, 0]); broken = false;
  assert.match((await get(at, '/statistik', asks('3.3.3.3', PASSWORD))).text, /Fehler im Proxy, siehe Protokoll<\/th><td>3<\/td>/);
  const said = log.filter((x) => x.includes('absichtlich')); assert.equal(said.length, 1); assert.ok(!said[0].includes(PASSWORD) && !said[0].includes('10.1.2.3'), said[0]);
});

test('Wird der Speicher knapp, trifft es gestaute Leitungen, zuerst die der gierigen Adresse, und nicht den ganzen Proxy', async () => {
  let full = 0; const data = folder(), p = await proxy({ ...HOPS, speedPerIp: 1e12, memory: { max: 1, used: () => full } }, data), calm = await couple(p.at, '7.7.7.7', '8.8.8.8'), ok = (await cable(p.at, ...calm, '7.7.7.7', '8.8.8.8'))!;
  const jam = async (fa: string, fb: string) => { const l = (await cable(p.at, ...await couple(p.at, fa, fb), fa, fb))!; l.y.ws.pause(); for (let i = 0; i < 200; i++) l.x.ws.send(Buffer.alloc(100_000)); return l; };
  const greedy: Awaited<ReturnType<typeof jam>>[] = []; for (let i = 0; i < 6; i++) greedy.push(await jam('6.6.6.6', `5.5.5.${i}`)); const one = await jam('4.4.4.1', '4.4.4.2');
  await until('es staut sich', () => p.stats().held > 7 * 100_000); await wait(300); assert.ok(greedy.every((l) => !l.x.closed), 'solange Platz ist, darf es sich stauen');
  full = 0.7; await until('die gierige Adresse verliert zuerst', () => greedy.filter((l) => l.x.closed).length >= 2); assert.equal(one.x.closed, 0); full = 0; const left = greedy.filter((l) => !l.x.closed).length; await wait(400);
  assert.equal(greedy.filter((l) => !l.x.closed).length, left, 'und nur, solange es knapp ist'); assert.equal(await ok.push(5, 1000), 5); assert.deepEqual(calm.map((d) => d.closed), [0, 0]);
  await p.close(); const day: any = Object.values(JSON.parse(fs.readFileSync(path.join(data, 'tage.json'), 'utf8')).tage).at(-1); assert.ok(day.abgewiesen['Speicher knapp'] >= 1);
});

test('Kommt der hohe Verbrauch nicht von den Leitungen, trennt der Proxy nur wenige und hört dann auf. Ein einzelnes langsames Handy lässt er ganz in Ruhe', async () => {
  let full = 0; const log: string[] = [], p = await proxy({ ...HOPS, patience: 200, speedPerIp: 1e12, log: (l) => log.push(l), memory: { max: 512 * 1024 ** 2, used: () => full } }), office: Dev[] = [];
  for (let i = 0; i < 30; i++) office.push(await login(p.at, '6.6.6.6')); const calm = await couple(p.at, '7.7.7.7', '8.8.8.8'), slow = (await cable(p.at, ...calm, '7.7.7.7', '8.8.8.8'))!; slow.y.ws.pause(); for (let i = 0; i < 400; i++) slow.x.ws.send(Buffer.alloc(100_000));
  await until('es staut sich', () => p.stats().held >= 100_000); full = 0.7; await wait(1500); assert.equal(slow.x.closed, 0, 'das Handy bleibt'); const gone = (): number => office.filter((d) => d.closed).length;
  assert.equal(gone(), 0, 'bei 70 % ohne nennenswerten Stau wird niemand getrennt'); full = 0.85; await until('jetzt müssen einige gehen', gone); const first = gone(); await wait(100); assert.ok(gone() <= 3 && first <= 3, `${gone()} auf einmal`);
  await wait(5000); assert.ok(gone() >= 3 && gone() <= 9, `${gone()} von 30 getrennt`); assert.deepEqual([...calm.map((d) => d.closed), slow.x.closed], [0, 0, 0]);
  assert.equal(log.filter((l) => /Speicher bleibt zu 85 % voll/.test(l)).length, 1); const left = gone(); full = 0.99; await wait(1000); assert.equal(gone(), left, 'mehr zu trennen hülfe nicht');
});

test('Lassen sich die Puffer des Betriebssystems nicht begrenzen, sagt der Proxy es und begrenzt, wie viele Leitungen sich zugleich stauen. Wer nur eine davon hat, behält sie', async () => {
  const log: string[] = [], p = await proxy({ ...HOPS, memory: { max: 0, used: () => undefined }, capped: () => undefined, speedPerIp: 1e12, log: (l) => log.push(l), linesPerDevice: 60 }), jam = (l: { x: { ws: any }; y: { ws: any } }): void => { l.y.ws.pause(); for (let i = 0; i < 200; i++) l.x.ws.send(Buffer.alloc(100_000)); };
  const slow = await couple(p.at, '4.4.4.1', '4.4.4.2'), phone = (await cable(p.at, ...slow, '4.4.4.1', '4.4.4.2'))!; jam(phone);
  const all: (typeof phone)[] = []; for (let i = 0; i < 2; i++) { const pair = await couple(p.at, '6.6.6.6', '6.6.6.7'); for (let k = 0; k < 20; k++) { const l = (await cable(p.at, ...pair, '6.6.6.6', '6.6.6.7'))!; all.push(l); jam(l); } }
  await until('höchstens 32 gestaut', () => all.filter((l) => l.x.closed).length >= 9); await wait(500);
  assert.equal(all.filter((l) => l.x.closed).length, 9, '41 staute es sich, 32 dürfen es'); assert.equal(phone.x.closed, 0); for (const said of [/Achtung: Die Puffer .* nicht begrenzen/, /Achtung: Speichergrenze .* nicht lesbar/]) assert.equal(log.filter((l) => said.test(l)).length, 1);
});

run('Staut es sich, hält das Betriebssystem je Verbindung nur wenig fest: Mit seinen eigenen Vorgaben sind es bis zu 6 MB, und hundert solche Leitungen beenden den Container', { timeout: 40_000, skip: process.platform !== 'linux' && 'nur unter Linux' }, async () => {
  const p = await proxy(HOPS), [a, b] = await couple(p.at, '4.4.4.1', '4.4.4.2'), l = (await cable(p.at, a, b, '4.4.4.1', '4.4.4.2'))!;
  // Erst zügig, damit das Betriebssystem die Puffer vergrößert, dann liest das andere Ende nichts mehr
  for (let i = 0; i < 40; i++) assert.equal(await l.push(20, 100_000), 20);
  l.y.ws.pause(); for (let i = 0; i < 400; i++) l.x.ws.send(Buffer.alloc(100_000)); await until('es staut sich', () => p.stats().held > 128 * 1024); await wait(1000);
  const port = p.port.toString(16).toUpperCase().padStart(4, '0'), waits = ['tcp', 'tcp6'].flatMap((f) => [...fs.readFileSync('/proc/net/' + f, 'latin1').matchAll(new RegExp(`^ *\\d+: [\\dA-F]+:${port} \\S+ 01 ([\\dA-F]+):([\\dA-F]+)`, 'gm'))].flatMap((m) => [parseInt(m[1], 16), parseInt(m[2], 16)]));
  assert.ok(waits.length >= 8); assert.ok(Math.max(...waits) > 30_000, 'es staut sich wirklich'); assert.ok(Math.max(...waits) < 200_000, `${Math.round(Math.max(...waits) / 1024)} KB in einem Puffer`);
});

test('Wer hinter derselben Adresse nur tippt, wartet nicht hinter den vollen Leitungen eines anderen', async () => {
  const p = await proxy({ ...HOPS, speedPerIp: 4_000_000, linesPerDevice: 60 }), typist = await couple(p.at, '6.6.6.6', '8.8.8.8'), keys = (await cable(p.at, ...typist, '6.6.6.6', '8.8.8.8'))!, all = [];
  for (let i = 0; i < 3; i++) { const pair = await couple(p.at, '6.6.6.6', '5.5.5.5'); for (let k = 0; k < 20; k++) all.push((await cable(p.at, ...pair, '6.6.6.6', '5.5.5.5'))!); }
  for (const l of all) for (let i = 0; i < 40; i++) l.x.ws.send(Buffer.alloc(50_000)); await wait(1500);
  const took: number[] = []; for (let i = 0; i < 15; i++) { const t = performance.now(); assert.equal(await keys.push(1, 50), 1); took.push(performance.now() - t); await wait(30); }
  assert.ok(all.some((l) => l.y.bytes < 40 * 50_000), 'die anderen sind noch dabei'); took.sort((x, y) => x - y); assert.ok(took[12] < 300, `je Tastendruck in ms: ${took.map(Math.round).join(', ')}`);
});

test('Viele Geräte einer Adresse wählen um die Wette: Zusammen dürfen sie weniger, als jedes für sich, und eine andere Adresse kommt durch', async () => {
  const p = await proxy(HOPS), many = await Promise.all(Array.from({ length: 8 }, () => login(p.at, '6.6.6.6'))), [a, b] = await couple(p.at, '7.7.7.7', '8.8.8.8'), said = (d: Dev, code: string): number => d.got.filter((m) => m.code === code).length;
  for (const d of many) for (let n = 1; n <= 200; n++) d.say({ t: 'waehlen', n, id: ids(1)[0] });
  await until('alle beantwortet', () => many.every((d) => d.closed || d.got.filter((m) => m.t === 'fehler').length === 200)); const done = many.reduce((n, d) => n + said(d, 'nichtGekoppelt'), 0);
  assert.ok(done <= 1000, `${done} Anwahlen bearbeitet`); assert.ok(done >= 800, `nur ${done} Anwahlen bearbeitet`); assert.equal(many.filter((d) => d.closed).length, 0); assert.ok(await cable(p.at, a, b, '7.7.7.7', '8.8.8.8'));
});

test('Schickt eine Adresse über viele Leitungen, so schnell sie kann, bekommt sie ihr Tempo und nicht den ganzen Proxy. Es geht nichts verloren, und andere merken nichts davon', async () => {
  const p = await proxy({ ...HOPS, speedPerIp: 20_000_000, linesPerDevice: 60 }), calm = await couple(p.at, '7.7.7.7', '8.8.8.8'), ok = (await cable(p.at, ...calm, '7.7.7.7', '8.8.8.8'))!, greedy = await couple(p.at, '6.6.6.6', '6.6.6.7'), sums: number[] = [];
  // Jede Leitung schickt 60 numerierte Stücke von 50 KB, zusammen 60 MB
  const t = Date.now(), start = p.stats().bytes;
  for (let i = 0; i < 20; i++) { const l = (await cable(p.at, ...greedy, '6.6.6.6', '6.6.6.7'))!; sums.push(0); l.y.ws.on('message', (d: Buffer) => { assert.equal(d.readUInt32BE(0), sums[i]++); }); for (let n = 0; n < 60; n++) { const b = Buffer.alloc(50_000); b.writeUInt32BE(n); l.x.ws.send(b); } }
  await until('jede Leitung kommt dran', () => Math.min(...sums) > 0); assert.ok(Math.min(...sums) < 60, 'und keine ist schon fertig'); for (let i = 0; i < 5; i++) assert.equal(await ok.push(5, 1000), 5);
  await until('alles kommt an', () => sums.every((n) => n === 60), 20_000); const rate = (p.stats().bytes - start) / (Date.now() - t) * 1000; assert.ok(rate < 30_000_000, `${Math.round(rate / 1e6)} MB in der Sekunde`);
  assert.deepEqual([...calm, ...greedy].map((d) => d.closed), [0, 0, 0, 0]);
});

/* ---------------------------------------------------------------- Jemand stellt die Uhr */

const RealDate = Date, HOUR = 3_600_000;
/** Stellt die Uhr des Rechners um so viele ms gegen die richtige. Sie läuft danach weiter, wie nach einer Berichtigung über das Netz. */
const setClock = (off: number): void => { globalThis.Date = off ? class extends RealDate { constructor(...a: any[]) { if (a.length) super(...(a as [number])); else super(RealDate.now() + off); } static now(): number { return RealDate.now() + off; } } as DateConstructor : RealDate; };
const testClock = (name: string, f: (off: number) => Promise<void>, ...offs: number[]): void => { for (const off of offs) test(`Uhr eine Stunde ${off < 0 ? 'zurück' : 'vor'}: ${name}`, async () => { try { await f(off); } finally { setClock(0); } }); };

testClock('Volle Leitungen laufen weiter, das Tempo ihrer Adresse gilt noch, und daneben tippt es sich wie vorher', async (off) => {
  const p = await proxy({ ...HOPS, speedPerIp: 10_000_000, linesPerDevice: 60 }), typist = await couple(p.at, '6.6.6.6', '8.8.8.8'), keys = (await cable(p.at, ...typist, '6.6.6.6', '8.8.8.8'))!, pair = await couple(p.at, '6.6.6.6', '5.5.5.5'), all: { x: { ws: any }; y: { bytes: number } }[] = [];
  for (let i = 0; i < 10; i++) all.push((await cable(p.at, ...pair, '6.6.6.6', '5.5.5.5'))!); for (const l of all) for (let i = 0; i < 200; i++) l.x.ws.send(Buffer.alloc(50_000));
  const sum = (): number => all.reduce((n, l) => n + l.y.bytes, 0), rate = async (): Promise<number> => { const t = performance.now(), before = sum(); await wait(1500); return (sum() - before) / (performance.now() - t) * 1000; };
  await until('es fließt', () => sum() > 5_000_000); setClock(off);
  const after = await rate(); assert.ok(after > 3_000_000 && after < 20_000_000, `danach ${(after / 1e6).toFixed(1)} MB in der Sekunde statt 10`);
  const t = performance.now(); assert.equal(await keys.push(3, 50), 3); assert.ok(performance.now() - t < 1500, 'getippt'); assert.deepEqual([...typist, ...pair].map((d) => d.closed), [0, 0, 0, 0]);
}, -HOUR, HOUR);

/** Wartet, bis jedes Gerät den letzten Ping beantwortet hat. Eine Antwort, die erst nach dem Stellen ankommt, zählte nach der neuen Uhr und verdeckte den Fehler. */
const quiet = (d: Dev): Promise<void> => new Promise((r) => d.ws.once('ping', () => setTimeout(r, 100)));

testClock('Niemand fliegt als tot hinaus, auch keine Leitung, auf der gerade etwas wartet', async (off) => {
  const p = await proxy({ ...HOPS, beat: 400 }), calm = await couple(p.at, '7.7.7.7', '8.8.8.8'), ok = (await cable(p.at, ...calm, '7.7.7.7', '8.8.8.8'))!, slow = await couple(p.at, '4.4.4.1', '4.4.4.2'), l = (await cable(p.at, ...slow, '4.4.4.1', '4.4.4.2'))!;
  l.y.ws.pause(); for (let i = 0; i < 100; i++) l.x.ws.send(Buffer.alloc(100_000)); await until('es staut sich', () => p.stats().held >= 100_000); await quiet(calm[0]);
  setClock(off); await wait(1000); assert.deepEqual([...calm, ...slow, ok.x, ok.y, l.x, l.y].map((c) => c.closed), [0, 0, 0, 0, 0, 0, 0, 0]);
  l.y.ws.resume(); await until('der Rest kommt an', () => l.y.bytes === 10_000_000); assert.equal(await ok.push(3, 1000), 3);
}, -HOUR, HOUR);

testClock('Wer wirklich weg ist, wird trotzdem bemerkt, und eine Leitung, auf der nichts mehr weitergeht, geht zu', async (off) => {
  const p = await proxy({ ...HOPS, beat: 400, dead: 1000, stall: 1000 }), [a, b] = await couple(p.at, '7.7.7.7', '8.8.8.8'), slow = await couple(p.at, '4.4.4.1', '4.4.4.2'), l = (await cable(p.at, ...slow, '4.4.4.1', '4.4.4.2'))!;
  l.y.ws.pause(); for (let i = 0; i < 100; i++) l.x.ws.send(Buffer.alloc(100_000)); await until('es staut sich', () => p.stats().held >= 100_000); await quiet(a);
  setClock(off); b.ws.pause(); const t = performance.now(); await until('b gilt als weg', () => a.got.some((m) => m.t === 'anwesend' && m.id === b.id && !m.da), 4000); assert.ok(performance.now() - t > 500, 'aber nicht sofort'); await until('die Leitung ist zu', () => p.stats().lines === 0, 4000);
  assert.deepEqual([a.closed, slow[0].closed, slow[1].closed], [0, 0, 0]);
}, -HOUR, HOUR);

testClock('Bei knappem Speicher gehen weiter gestaute Leitungen', async (off) => {
  let full = 0; const p = await proxy({ ...HOPS, speedPerIp: 1e12, memory: { max: 1, used: () => full } }), slow = await couple(p.at, '4.4.4.1', '4.4.4.2'), l = (await cable(p.at, ...slow, '4.4.4.1', '4.4.4.2'))!;
  l.y.ws.pause(); for (let i = 0; i < 100; i++) l.x.ws.send(Buffer.alloc(100_000)); await until('es staut sich', () => p.stats().held >= 100_000); await wait(500);
  setClock(off); full = 0.7; await until('gekappt', () => l.x.closed, 4000); assert.deepEqual(slow.map((d) => d.closed), [0, 0]);
}, -HOUR);

testClock('Gesunde Verbindungen gehen bei knappem Speicher erst nach der vollen Wartezeit, aber dann', async (off) => {
  let full = 0; const p = await proxy({ ...HOPS, patience: 1500, memory: { max: 512 * 1024 ** 2, used: () => full } }), office: Dev[] = [], gone = (): number => office.filter((d) => d.closed).length; for (let i = 0; i < 10; i++) office.push(await login(p.at, '6.6.6.6'));
  full = 0.85; await wait(300); setClock(off); await wait(600); assert.equal(gone(), 0, 'zu früh'); await until('jetzt', gone, 4000);
}, -HOUR, HOUR);

testClock('Zähler je Minute gehen weder früher noch später zu Ende', async (off) => {
  const r = new Rate(2, 300); assert.ok(r.take('a')); assert.ok(r.take('a')); assert.ok(r.full('a')); setClock(off); r.sweep();
  assert.ok(r.full('a')); assert.equal(r.take('a'), false); await wait(350); assert.equal(r.full('a'), false); assert.ok(r.take('a'));
}, -HOUR, HOUR);

test('Ein Tempo von 0 hielte alle Leitungen wortlos an, darum startet der Proxy damit nicht', () => {
  const speed = (TEMPO_MB_JE_IP: string): number => config({ TEMPO_MB_JE_IP }, '').speedPerIp; for (const bad of ['0', '00', '-1', '1.5']) assert.throws(() => speed(bad), /TEMPO_MB_JE_IP/); assert.equal(speed('1'), 1024 ** 2); assert.equal(speed(''), 25 * 1024 ** 2);
  return Promise.resolve();
});

test('Beim Start steht im Protokoll, welcher Tag ist und nach welcher Uhr. Eine Zeitzone, die es nicht gibt, fällt auf', async () => {
  const at = async (tz: string): Promise<string> => { const log: string[] = [], old = process.env.TZ; process.env.TZ = tz; try { await proxy({ log: (l) => log.push(l) }); } finally { if (old === undefined) delete process.env.TZ; else process.env.TZ = old; } return log.join('\n'); };
  const good = await at('Europe/Vienna'); assert.match(good, /Heute ist der \d{4}-\d\d-\d\d, ein Tag beginnt um Mitternacht nach Europe\/Vienna/); assert.ok(!/Achtung: Die Zeitzone/.test(good));
  assert.match(await at('Europa/Wien'), /Achtung: Die Zeitzone Europa\/Wien aus TZ gibt es hier nicht/);
});

test('Der Proxy sieht den ganzen Speicher seines Containers, auch die Puffer des Betriebssystems, und zählt zwischengespeicherte Dateien nicht mit', () => {
  const dir = folder() + '/', put = (o: Record<string, string>): void => { for (const [f, t] of Object.entries(o)) fs.writeFileSync(dir + f, t); };
  assert.equal(memoryOf(dir).used(), undefined, 'kein Container'); put({ 'memory.max': 'max\n', 'memory.current': '900\n' }); assert.equal(memoryOf(dir).used(), undefined, 'keine Grenze');
  put({ 'memory.max': '1000\n', 'memory.stat': 'anon 500\nfile 200\nsock 200\n' }); const m = memoryOf(dir); assert.equal(m.used(), 0.7); put({ 'memory.current': '300\n' }); assert.equal(m.used(), 0.3);
  fs.rmSync(dir + 'memory.current'); assert.equal(m.used(), undefined, 'mitten im Betrieb nicht mehr lesbar');
  return Promise.resolve();
});
