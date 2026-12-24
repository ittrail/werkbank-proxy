import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { after, test } from 'node:test';
import type { Config } from '../src/config';
import type { Proxy } from '../src/server';
import type { Identity, Line } from '@werkbank/remote/types';

// ws ist CommonJS und holt sich node-Module mit require; das gebündelte ES-Modul hat keins. Deshalb erst setzen, dann laden.
(globalThis as any).require ??= createRequire(import.meta.url);
const { default: WebSocket } = await import('ws');
const { config, ipOf } = await import('../src/config');
const { startProxy } = await import('../src/server');
const { Store, DAY } = await import('../src/store');
const { createRelay } = await import('@werkbank/remote/relay-client');
const { createIdentity, signFor, spkiOf } = await import('@werkbank/remote/identity');
const { secureClient, secureServer } = await import('@werkbank/remote/tunnel');
const { CLOSE, LOGIN_PURPOSE, normalizeProxy } = await import('@werkbank/remote/protocol');
type Sock = InstanceType<typeof WebSocket>;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => unknown, ms = 15_000): Promise<void> { for (const end = Date.now() + ms; !(await ok()); await wait(10)) if (Date.now() > end) assert.fail('Nicht eingetreten: ' + what); }
const code = (c: string) => (e: unknown): boolean => { assert.equal((e as { code?: string }).code, c); return true; };

const cleanup: (() => unknown)[] = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const folder = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-proxy-')); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const PAGES = folder();
fs.writeFileSync(path.join(PAGES, 'koppeln.html'), '<!doctype html><title>Koppeln</title><script src="koppeln.js"></script>'); fs.writeFileSync(path.join(PAGES, 'koppeln.js'), '1'); fs.writeFileSync(path.join(PAGES, 'geheim.env'), 'x');

async function proxy(data = folder(), extra: Partial<Config> = {}): Promise<Proxy & { url: string; data: string; log: string[] }> {
  const log: string[] = [], p = await startProxy({ ...config({ PORT: '0', DATEN_ORDNER: data }, PAGES), log: (l) => log.push(l), ...extra });
  cleanup.push(() => p.close());
  return { ...p, url: `http://127.0.0.1:${p.port}`, data, log };
}

/** Eine Werkbank mit allem, was sie vom Proxy gehört hat */
function bench(url: string, me: Identity = createIdentity(), times = {}) {
  const heard: string[] = [], lines: (Line & { invite?: string })[] = [], here = new Set<string>(), proofs = new Map<string, string | undefined>();
  const relay = createRelay(url, me, {
    status: () => heard.push(relay.status), line: (l, invite) => lines.push({ ...l, invite }),
    presence: (id, on) => { if (on) here.add(id); else here.delete(id); heard.push(`${on ? 'da' : 'weg'} ${id}`); }, removed: (id, proof) => { heard.push('getrennt ' + id); proofs.set(id, proof); return true; },
  }, { first: 50, max: 300, ...times });
  cleanup.push(() => relay.close());
  return { me, id: me.id, relay, heard, lines, here, proofs, on: () => until('verbunden', () => relay.status === 'verbunden') };
}
type Bench = ReturnType<typeof bench>;
async function pair(url: string): Promise<[Bench, Bench]> {
  const a = bench(url), b = bench(url);
  a.relay.allow([b.id]); b.relay.allow([a.id]);
  await until('beide da', () => a.here.has(b.id) && b.here.has(a.id));
  return [a, b];
}
async function connect(a: Bench, b: Bench): Promise<[Duplex, Duplex]> {
  const n = b.lines.length, l = await a.relay.dial(b.id);
  await until('Anruf', () => b.lines.length > n);
  assert.equal(b.lines[n].peerId, a.id);
  return [l.stream, b.lines[n].stream];
}
const collect = (s: Duplex, n: number): Promise<Buffer> => new Promise((ok, no) => { const got: Buffer[] = []; let sum = 0; s.on('data', (d: Buffer) => { got.push(d); sum += d.length; if (sum >= n) ok(Buffer.concat(got)); }); s.once('close', () => no(new Error('zu früh zu'))); });

/** Spricht das Protokoll von Hand, damit man es auch falsch sprechen kann */
async function raw(url: string, at = '/geraet', head = {}) {
  const ws: Sock = new WebSocket(url.replace('http', 'ws') + at, { headers: head }), got: any[] = [], out = { ws, got, closed: 0, status: 0, why: '', say: (m: unknown) => ws.send(typeof m === 'string' || Buffer.isBuffer(m) ? m : JSON.stringify(m)) };
  cleanup.push(() => ws.terminate());
  ws.on('message', (d, bin) => got.push(bin ? d : String(d).startsWith('{') ? JSON.parse(String(d)) : String(d))); ws.on('error', (e) => { out.why = e.message; }); ws.on('close', (c) => { out.closed = c; });
  ws.on('unexpected-response', (_q, r) => { out.status = r.statusCode!; ws.terminate(); });
  await until('Antwort', () => ws.readyState !== WebSocket.CONNECTING);
  return out;
}
const hello = (url: string, me: Identity, nonce: string, host = new URL(url).host) => ({ t: 'anmeldung', v: 1, id: me.id, host, spki: spkiOf(me.cert).toString('base64url'), sig: signFor(me, LOGIN_PURPOSE, [host, nonce, me.id]).toString('base64url') });
async function login(url: string, me = createIdentity()) {
  const r = await raw(url); await until('Frage', () => { if (r.closed && !r.got[0]) assert.fail(`Leitung kam nicht zustande: Status ${r.status}, ${r.closed} ${r.why}`); return r.got[0]; });
  r.say(hello(url, me, r.got[0].nonce)); await until('Willkommen', () => r.got.some((m) => m.t === 'willkommen'));
  return { ...r, me, id: me.id, closed: () => r.closed, last: (t: string) => r.got.findLast((m) => m.t === t) };
}
const get = (url: string, p: string, o: http.RequestOptions = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> => new Promise((ok, no) => {
  const u = new URL(url); // nicht fetch: Das räumt „..“ schon vor dem Absenden weg
  http.request({ host: u.hostname, port: u.port, path: p, ...o }, (r) => { let body = ''; r.setEncoding('utf8').on('data', (d) => { body += d; }).on('end', () => ok({ status: r.statusCode!, body, headers: r.headers })); }).on('error', no).end();
});

test('Anmeldung: nur mit eigenem Schlüssel, für diesen Hostnamen und diese Frage', async () => {
  const p = await proxy(), me = createIdentity(), other = createIdentity();
  const ask = async () => { const r = await raw(p.url); await until('Frage', () => r.got[0]); return r; };
  const good = await login(p.url, me), used = await ask(), first = hello(p.url, me, used.got[0].nonce);
  used.say(first); await until('zweite Anmeldung', () => used.got[1]?.t === 'willkommen');
  await until('erste Verbindung ersetzt', () => good.closed() === CLOSE.replaced);
  const wrong: [string, (nonce: string) => unknown, number][] = [
    ['alte Unterschrift noch einmal', () => first, CLOSE.denied],
    ['fremde Kennung, eigener Schlüssel', (n) => ({ ...hello(p.url, other, n), id: me.id }), CLOSE.denied],
    ['fremde Kennung und fremder Schlüssel, eigene Unterschrift', (n) => ({ ...hello(p.url, me, n), sig: signFor(other, LOGIN_PURPOSE, [new URL(p.url).host, n, me.id]).toString('base64url') }), CLOSE.denied],
    ['Unterschrift für einen anderen Proxy', (n) => hello(p.url, me, n, 'proxy.example.at'), CLOSE.denied],
    ['Hostname nachträglich getauscht', (n) => ({ ...hello(p.url, me, n, 'proxy.example.at'), host: new URL(p.url).host }), CLOSE.denied],
    ['andere Version', (n) => ({ ...hello(p.url, me, n), v: 2 }), CLOSE.version],
    ['ohne Anmeldung', () => ({ t: 'erlaubt', ids: [] }), CLOSE.protocol],
  ];
  for (const [what, m, expected] of wrong) { const r = await ask(); r.say(m(r.got[0].nonce)); await until(what, () => r.closed); assert.equal(r.closed, expected, what); assert.equal(r.got.length, 1, what); }
  assert.equal(used.closed, 0, 'Fehlversuche stören die echte Verbindung nicht');
  used.say(first); await until('zweimal anmelden', () => used.closed === CLOSE.protocol);
  assert.ok(!p.log.some((l) => l.includes(me.id) || l.includes('127.0.0.1')), 'keine Kennungen und Adressen im Protokoll');
  const strict = await proxy(undefined, { hosts: ['proxy.example.at'] }), s = await raw(strict.url); await until('Frage', () => s.got[0]);
  s.say(hello(strict.url, me, s.got[0].nonce)); await until('falscher Name', () => s.closed === CLOSE.denied);
});

test('Leitung und Anwesenheit nur, wenn beide einander durchlassen', async () => {
  const p = await proxy(), [a, b, c] = [bench(p.url), bench(p.url), bench(p.url)];
  a.relay.allow([b.id, c.id]); b.relay.allow([]); c.relay.allow([a.id]);
  await until('a und c', () => a.here.has(c.id) && c.here.has(a.id)); await b.on(); await wait(100);
  assert.deepEqual([...a.here], [c.id]); assert.deepEqual([...b.here], []);
  await assert.rejects(a.relay.dial(b.id), code('nichtGekoppelt')); await assert.rejects(b.relay.dial(a.id), code('nichtGekoppelt'));
  await assert.rejects(a.relay.dial(createIdentity().id), code('nichtGekoppelt'), 'unbekannt sieht aus wie nicht gekoppelt'); await assert.rejects(a.relay.dial(a.id), code('abgelehnt'));
  b.relay.allow([a.id]); await until('jetzt auch b', () => a.here.has(b.id) && b.here.has(a.id));
  const [x, y] = await connect(a, b);
  x.write('hin'); y.write('her'); assert.equal(String(await collect(y, 3)), 'hin'); assert.equal(String(await collect(x, 3)), 'her');
  // Ordentliches Ende: Alles Geschriebene kommt noch an, dann ist drüben Schluss, ohne Fehler
  let ended = false, failed = false; y.on('end', () => { ended = true; }).on('error', () => { failed = true; });
  const rest = collect(y, 300_000); x.end(Buffer.alloc(300_000, 7)); assert.equal((await rest).length, 300_000);
  await until('Ende', () => ended && x.destroyed && y.destroyed); assert.equal(failed, false); await until('weg', () => p.stats().lines === 0);
  c.relay.close(); await until('c weg', () => !a.here.has(c.id)); await assert.rejects(a.relay.dial(c.id), code('offline'));
});

test('TLS durch den Proxy', async () => {
  const p = await proxy(), [a, b] = await pair(p.url), [x, y] = await connect(a, b);
  const [s, c] = await Promise.all([secureServer(y, b.me, (id) => id === a.id), secureClient(x, a.me, b.id)]);
  const data = randomBytes(3_000_000), got = collect(s.socket, data.length); c.socket.write(data); assert.ok(data.equals(await got));
  c.socket.end(); await until('beide zu', () => s.socket.destroyed && c.socket.destroyed);
});

test('Einladung: öffnet genau eine Tür, für eine Weile und wenige Versuche', async () => {
  const p = await proxy(undefined, { triesPerInvite: 3 }), a = bench(p.url), b = bench(p.url), no = randomBytes(16).toString('hex');
  await a.on(); await b.on();
  await assert.rejects(b.relay.dialInvite(no), code('einladungUnbekannt'));
  await a.relay.openInvite(no, Date.now() + 60_000);
  await assert.rejects(b.relay.openInvite(no, Date.now() + 60_000), code('abgelehnt'), 'niemand übernimmt eine fremde Nummer'); await assert.rejects(a.relay.dialInvite(no), code('abgelehnt'));
  const l = await b.relay.dialInvite(no); assert.equal(l.peerId, a.id); await until('Anruf', () => a.lines[0]); assert.equal(a.lines[0].peerId, b.id); assert.equal(a.lines[0].invite, no);
  l.stream.write('beitritt'); assert.equal(String(await collect(a.lines[0].stream, 8)), 'beitritt');
  await assert.rejects(b.relay.dial(a.id), code('nichtGekoppelt'), 'die Einladung allein koppelt nicht');
  await b.relay.dialInvite(no); await b.relay.dialInvite(no); await assert.rejects(b.relay.dialInvite(no), code('einladungUnbekannt'), 'zu oft');
  const short = randomBytes(16).toString('hex'); await a.relay.openInvite(short, Date.now() + 300); await wait(400); await assert.rejects(b.relay.dialInvite(short), code('einladungUnbekannt'), 'abgelaufen');
  const shut = randomBytes(16).toString('hex'); await a.relay.openInvite(shut, Date.now() + 60_000); a.relay.closeInvite(shut); await wait(100); await assert.rejects(b.relay.dialInvite(shut), code('einladungUnbekannt'), 'zurückgezogen');
});

test('Einmalschlüssel: einmal und kurz', async () => {
  const p = await proxy(undefined, { pickup: 700 }), [a, b] = [await login(p.url), await login(p.url)];
  a.say({ t: 'erlaubt', ids: [b.id] }); b.say({ t: 'erlaubt', ids: [a.id] }); await until('da', () => a.last('da')?.ids.length || a.last('anwesend')?.da);
  const keys = async (n: number): Promise<[string, string]> => { a.say({ t: 'waehlen', n, id: b.id }); await until('Schlüssel', () => a.last('leitung')?.n === n && b.last('anruf')); await wait(50); return [a.last('leitung').key, b.last('anruf').key]; };
  const [ka, kb] = await keys(1); assert.notEqual(ka, kb);
  const x = await raw(p.url, '/leitung/' + ka), again = await raw(p.url, '/leitung/' + ka); assert.equal(again.status, 404, 'zweites Mal');
  assert.deepEqual(x.got, [], 'vor dem zweiten Ende geht nichts los');
  const y = await raw(p.url, '/leitung/' + kb); await until('los', () => x.got[0] === 'los' && y.got[0] === 'los'); assert.equal((await raw(p.url, '/leitung/' + kb)).status, 404);
  const [kc, kd] = await keys(2), z = await raw(p.url, '/leitung/' + kc); await until('niemand hebt ab', () => z.closed === CLOSE.notPicked); assert.equal((await raw(p.url, '/leitung/' + kd)).status, 404, 'verfallen');
  assert.equal((await raw(p.url, '/leitung/' + randomBytes(32).toString('base64url'))).status, 404);
});

test('50 MB in beide Richtungen, eine davon stockend: gleich, vollständig, ohne Speicherberg', { timeout: 180_000 }, async (t) => {
  const p = await proxy(), [a, b] = await pair(p.url), [x, y] = await connect(a, b), size = 50 * 1024 ** 2, block = randomBytes(1024 ** 2 + 13);
  const base = process.memoryUsage().arrayBuffers;
  let sent = 0, heldMax = 0, memMax = 0;
  const watch = setInterval(() => { heldMax = Math.max(heldMax, p.stats().held); memMax = Math.max(memMax, process.memoryUsage().arrayBuffers - base); }, 5);
  t.after(() => clearInterval(watch));
  const send = async (s: Duplex, tally = false): Promise<string> => {
    const h = createHash('sha256');
    for (let n = 0; n < size;) { const part = Buffer.from(block.subarray(n % 977, n % 977 + Math.min(size - n, 300_000 + n % 1000))); part.writeUInt32LE(n); h.update(part); n += part.length; if (tally) sent = n; if (!s.write(part)) await new Promise((r) => s.once('drain', r)); }
    return h.digest('hex');
  };
  const receive = async (s: Duplex, slow: boolean): Promise<string> => {
    const h = createHash('sha256'); let n = 0, next = 10 * 1024 ** 2;
    for await (const d of s.iterator({ destroyOnReturn: false })) { h.update(d); n += d.length; if (slow && n > next) { next += 10 * 1024 ** 2; await wait(200); } if (n >= size) break; }
    assert.equal(n, size); return h.digest('hex');
  };
  const up = send(x, true), back = send(y), fast = receive(x, false);
  await wait(1500); const stuck = sent; await wait(500);
  assert.equal(sent, stuck, 'der Sender steht, solange niemand liest'); assert.ok(sent < 20 * 1024 ** 2, `${sent} Byte trotz Stau angenommen`);
  assert.equal(await fast, await back, 'die andere Richtung läuft unterdessen weiter');
  assert.equal(await receive(y, true), await up);
  clearInterval(watch);
  assert.ok(heldMax < 512 * 1024, `der Proxy hielt bis zu ${heldMax} Byte`); assert.ok(memMax < 60 * 1024 ** 2, `Speicher wuchs um ${memMax}`);
  await until('abgerechnet', () => p.stats().held === 0);
});

test('Beweis einer Trennung: Der Proxy hebt ihn auf und reicht ihn weiter, wie er ist; ohne Quittung immer wieder', async () => {
  const p = await proxy(), [a, b] = await pair(p.url), part = (id: string) => ({ id, pairing: 'nummer', at: 1234567 });
  a.relay.allow([], [part(b.id)]);
  await until('b weiß es', () => b.heard.includes('getrennt ' + a.id));
  assert.match(b.proofs.get(a.id)!, /^1234567\.nummer\.[\w-]{122}\.[\w-]{86}$/);
  // Der andere ist aus und der Proxy startet neu. Die Datei trägt den Tag wie bisher, damit auch ein älterer Proxy sie lesen kann, der Beweis steht daneben
  const [c, d] = await pair(p.url); c.relay.close(); await until('c weg', () => !d.here.has(c.id));
  d.relay.allow([], [part(c.id)]); await wait(200); await p.close(); d.relay.close();
  const file = path.join(p.data, 'geraete', d.id + '.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Number.isSafeInteger(saved.getrennt[c.id])); assert.match(saved.beweise[c.id], /^1234567\./);
  const q = await proxy(p.data), tell = async (): Promise<any> => { const r = await login(q.url, c.me); r.say({ t: 'erlaubt', ids: [d.id] }); await until('Liste', () => r.last('da')); const m = r.last('getrennt'); r.ws.terminate(); return m; };
  assert.deepEqual([await tell(), await tell()], [{ t: 'getrennt', id: d.id, beweis: saved.beweise[c.id] }, { t: 'getrennt', id: d.id, beweis: saved.beweise[c.id] }], 'ohne Quittung immer wieder');
  await q.close();
  // Ältere Datei ohne Beweise, und Unsinn in der neuen: Die Trennung selbst bleibt
  for (const beweise of [undefined, { [c.id]: 'x' }, { [c.id]: 7 }, 5]) {
    fs.writeFileSync(file, JSON.stringify({ ...saved, beweise })); const o = await proxy(p.data), r = await login(o.url, c.me);
    r.say({ t: 'erlaubt', ids: [d.id] }); await until('Liste', () => r.last('da')); assert.deepEqual(r.last('getrennt'), { t: 'getrennt', id: d.id }); await o.close();
  }
  // Was kein Beweis sein kann, nimmt er nicht an; ein Beweis für jemanden, der gar nicht auf der Liste stand, bewirkt nichts
  const s = await proxy(), e = bench(s.url), f = bench(s.url), some = 'x'.repeat(50); await e.on(); await f.on();
  for (const bad of [{ [f.id]: 'zu kurz' }, { [f.id]: 'x'.repeat(301) }, { [f.id]: some + '"' }, { niemand: some }, {}, [], 'x', 7, null, Object.fromEntries(Array.from({ length: 101 }, () => [createHash('sha256').update(randomBytes(8)).digest('hex').replace(/[0189]/g, 'a').slice(0, 51) + 'a', some]))]) {
    const r = await login(s.url); r.say({ t: 'erlaubt', ids: [], getrennt: bad }); await until(JSON.stringify(bad).slice(0, 60), () => r.closed() === CLOSE.protocol);
  }
  f.relay.allow([e.id]); const r = await login(s.url, e.me); r.say({ t: 'erlaubt', ids: [], getrennt: { [f.id]: some } }); await until('Liste', () => r.last('da')); await wait(200);
  assert.ok(!f.heard.some((h) => h.startsWith('getrennt')));
});

test('Kein Platz mehr für Beweise: Die Trennung kommt trotzdem an', async () => {
  const p = await proxy(folder(), { ids: 5 }), [a, b] = await pair(p.url);
  a.relay.allow([], [{ id: b.id, pairing: '', at: 1 }]);
  await until('b weiß es', () => b.heard.includes('getrennt ' + a.id)); assert.equal(b.proofs.get(a.id), undefined);
});

test('Trennen: sofort, und wer gerade weg war, erfährt es später genau so lange, bis er quittiert', async () => {
  const p = await proxy(), [a, b] = await pair(p.url), [x, y] = await connect(a, b);
  a.relay.allow([]);
  await until('b weiß es', () => b.heard.includes('getrennt ' + a.id)); await until('Leitung weg', () => x.destroyed && y.destroyed && p.stats().lines === 0);
  await assert.rejects(b.relay.dial(a.id), code('nichtGekoppelt'));
  // c ist aus, während d trennt; dann ist auch d aus, und der Proxy startet neu
  const [c, d] = await pair(p.url); c.relay.close(); await until('c weg', () => !d.here.has(c.id)); d.relay.allow([]); await wait(200); d.relay.close(); await p.close();
  const q = await proxy(p.data), r1 = await login(q.url, c.me); r1.say({ t: 'erlaubt', ids: [d.id] });
  await until('Nachricht', () => r1.last('getrennt')?.id === d.id); r1.ws.terminate(); // ohne Quittung
  const later = bench(q.url, c.me); later.relay.allow([d.id]); await until('noch einmal', () => later.heard.includes('getrennt ' + d.id)); await wait(150); later.relay.close();
  const last = await login(q.url, c.me); last.say({ t: 'erlaubt', ids: [d.id] }); await until('Liste', () => last.last('da')); assert.equal(last.last('getrennt'), undefined, 'quittiert ist quittiert');
  // Neu gekoppelt darf die alte Trennung nicht nachwirken
  const d2 = bench(q.url, d.me); d2.relay.allow([c.id]); await until('wieder zusammen', () => d2.here.has(c.id)); assert.ok(!d2.heard.some((h) => h.startsWith('getrennt')));
});

test('Neustart: Kopplung und offene Einladung überstehen ihn, beide verbinden sich von selbst', async () => {
  const p = await proxy(), [a, b] = await pair(p.url), no = randomBytes(16).toString('hex');
  await a.relay.openInvite(no, Date.now() + 60_000);
  const crash = folder(); fs.cpSync(p.data, crash, { recursive: true }); // so läge es nach einem Stromausfall da
  const text = fs.readdirSync(path.join(crash, 'geraete')).map((f) => fs.readFileSync(path.join(crash, 'geraete', f), 'utf8')).join(); assert.ok(!/127\.0\.0|::1/.test(text));
  await p.close(); await until('beide merken es', () => a.relay.status !== 'verbunden' && b.relay.status !== 'verbunden'); assert.ok(!a.here.has(b.id));
  await wait(400); assert.equal(a.relay.status, 'offline'); assert.equal((a.relay.error as { k: string }).k, 'remote.relayUnreachable'); await assert.rejects(a.relay.dial(b.id), code('proxyWeg'));
  const q = await proxy(p.data, { port: p.port }); await until('wieder da', () => a.here.has(b.id) && b.here.has(a.id)); assert.equal(a.relay.error, undefined); await connect(a, b);
  assert.equal((await b.relay.dialInvite(no)).peerId, a.id); await q.close();
  // Nach dem Absturz: Die Kopplung gilt, bevor sich jemand neu erklärt hat, und eine beschädigte Datei stört die anderen nicht
  fs.writeFileSync(path.join(crash, 'geraete', createIdentity().id + '.json'), '{"v":1,"erl'); fs.writeFileSync(path.join(crash, 'geraete', b.id + '.json.tmp'), 'halb');
  const z = await proxy(crash, { pickup: 300 }), a2 = await login(z.url, a.me), c = bench(z.url); await c.on(); await assert.rejects(c.relay.dialInvite(no), code('offline'), 'a hebt hier nicht ab'); assert.equal(a2.last('anruf')?.invite, no);
  assert.ok(z.log.some((l) => l.includes('1 beschädigte'))); assert.deepEqual(fs.readdirSync(path.join(crash, 'geraete')).filter((f) => !f.endsWith('.json')).map((f) => f.slice(52)), ['.json.defekt']);
});

test('Neue Steuerverbindung ersetzt die alte, ohne dass die Gegenstelle etwas merkt', async () => {
  const p = await proxy(), [a, b] = await pair(p.url), [x, y] = await connect(a, b), before = b.heard.length;
  const twin = bench(p.url, a.me); twin.relay.allow([b.id]); await until('Zwilling da', () => twin.here.has(b.id));
  await until('alte weiß es', () => (a.relay.error as { k: string } | undefined)?.k === 'remote.relayDuplicate'); assert.equal(a.relay.status, 'offline');
  await wait(400); assert.equal(twin.relay.status, 'verbunden', 'die beiden verdrängen sich nicht im Kreis'); assert.equal(b.heard.length, before);
  x.write('noch da'); assert.equal(String(await collect(y, 7)), 'noch da');
  twin.relay.close(); await until('weg', () => !b.here.has(a.id)); a.relay.wakeUp(); await until('zurück', () => b.here.has(a.id));
});

test('Grenzen greifen', async () => {
  const p = await proxy(undefined, { linesPerDevice: 2, bytesPerDay: 200_000, invitesPerDevice: 1 }), [a, b] = await pair(p.url);
  const [x, y] = await connect(a, b); await connect(a, b); await assert.rejects(a.relay.dial(b.id), code('ueberlastet'), 'Leitungen je Gerät');
  await a.relay.openInvite('a'.repeat(16), Date.now() + 9e4); await assert.rejects(a.relay.openInvite('b'.repeat(16), Date.now() + 9e4), code('ueberlastet'));
  y.resume(); x.write(Buffer.alloc(300_000)); await until('Tagesmenge', () => x.destroyed && y.destroyed);
  await until('die Werkbank nennt den Grund', () => a.relay.status === 'offline' && (a.relay.error as { k: string } | undefined)?.k === 'remote.relayBusy'); await assert.rejects(a.relay.dial(b.id), code('proxyWeg'), 'heute nichts mehr');
  const ip = await proxy(undefined, { connectionsPerIp: 2, hops: 1 }), from = (s: string) => raw(ip.url, '/geraet', { 'X-Forwarded-For': s });
  assert.deepEqual([(await from('9.9.9.9, 1.1.1.1')).status, (await from('8.8.8.8, 1.1.1.1')).status, (await from('7.7.7.7, 1.1.1.1')).status, (await from('1.1.1.1, 2.2.2.2')).status], [0, 0, 429, 0], 'gezählt wird, was der eigene Proxy angehängt hat');
  const log = await proxy(undefined, { loginsPerMinute: 2 }); await raw(log.url); await raw(log.url); assert.equal((await raw(log.url)).status, 429);
  const busy = bench(log.url); await until('verständlich gemeldet', () => (busy.relay.error as { k: string } | undefined)?.k === 'remote.relayBusy');
  const all = await proxy(undefined, { connections: 1 }); await raw(all.url); assert.equal((await raw(all.url)).status, 503);
  const files = await proxy(undefined, { newDevicesPerIp: 1 }), [c, d] = [bench(files.url), bench(files.url)]; await c.on(); await d.on(); c.relay.allow([d.id]); await wait(100); d.relay.allow([c.id]);
  await until('zweites Gerät abgewiesen', () => d.relay.status === 'offline'); assert.equal(fs.readdirSync(path.join(files.data, 'geraete')).length, 1);
});

test('Kaputtes und Riesiges trifft nur den Absender', async () => {
  const p = await proxy(), [a, b] = await pair(p.url);
  const bad: (string | Buffer)[] = ['{', 'null', '[]', '{"t":"toString"}', '{"t":"__proto__"}', '{"t":"waehlen"}', '{"t":"waehlen","n":-1,"id":"x"}', '{"t":"erlaubt","ids":["../../etc"]}', '{"t":"erlaubt","ids":{"length":1}}', JSON.stringify({ t: 'erlaubt', ids: Array(1001).fill(a.id) }), Buffer.from('{"t":"erlaubt","ids":[]}')];
  for (const m of bad) { const r = await login(p.url); r.say(m); await until(String(m).slice(0, 40), () => r.closed()); assert.equal(r.closed(), CLOSE.protocol); }
  const big = await login(p.url); big.say(Buffer.alloc(1_000_000)); await until('Riesennachricht', () => big.closed()); assert.equal(big.closed(), 1009);
  const flood = await login(p.url); for (let i = 0; i < 700; i++) flood.say({ t: 'quittung', id: a.id }); await until('Flut', () => flood.closed() === CLOSE.limit);
  // Auf der Leitung: Text und zu große Stücke beenden sie, sonst nichts
  const r = await login(p.url), s = await login(p.url); r.say({ t: 'erlaubt', ids: [s.id] }); s.say({ t: 'erlaubt', ids: [r.id] }); await until('da', () => r.last('da')?.ids.length || r.last('anwesend'));
  for (const [n, m] of [[1, 'Text'], [2, Buffer.alloc(200_000)]] as const) {
    r.say({ t: 'waehlen', n, id: s.id }); await until('Schlüssel', () => r.last('leitung')?.n === n && s.got.filter((x) => x.t === 'anruf').length === n);
    const x = await raw(p.url, '/leitung/' + r.last('leitung').key), y = await raw(p.url, '/leitung/' + s.last('anruf').key); await until('los', () => x.got.length && y.got.length);
    x.say(m); await until('beide zu', () => x.closed && y.closed); assert.deepEqual(y.got, ['los']);
  }
  const [x, y] = await connect(a, b); x.write('ok'); assert.equal(String(await collect(y, 2)), 'ok'); assert.equal(a.heard.filter((h) => h.startsWith('weg')).length, 0);
});

test('Ein boshafter Proxy: Die App prüft alles und lässt sich nichts unterschieben', async () => {
  const { WebSocketServer } = await import('ws'), server = new WebSocketServer({ port: 0 }), me = createIdentity(), friend = createIdentity().id, stranger = createIdentity().id, asked: string[] = [];
  cleanup.push(() => { for (const c of server.clients) c.terminate(); server.close(); });
  server.on('connection', (ws, req) => {
    if (req.url !== '/geraet') { asked.push(req.url!); return ws.send(Buffer.from('kein los')); }
    ws.send(JSON.stringify({ t: 'willkommen' })); // vor der Anmeldung
    ws.send(JSON.stringify({ t: 'frage', v: 1, nonce: randomBytes(32).toString('base64url') }));
    ws.on('message', (d) => {
      const m = JSON.parse(String(d)), key = randomBytes(32).toString('base64url');
      if (m.t === 'anmeldung') ws.send(JSON.stringify({ t: 'willkommen' }));
      if (m.t === 'erlaubt') for (const x of ['Unsinn', '{"t":"da","ids":7}', { t: 'da', ids: [stranger] }, { t: 'anwesend', id: stranger, da: true }, { t: 'getrennt', id: stranger }, { t: 'anruf', id: stranger, key }, { t: 'anruf', id: stranger, key, invite: 'x'.repeat(20) }, { t: 'anruf', id: friend, key: '../geraet' }, { t: 'anwesend', id: friend, da: true }]) ws.send(typeof x === 'string' ? x : JSON.stringify(x));
      if (m.t === 'waehlen') ws.send(JSON.stringify({ t: 'leitung', n: m.n, id: m.n === 1 ? stranger : friend, key }));
    });
  });
  await until('Port', () => server.address());
  const a = bench(`http://127.0.0.1:${(server.address() as { port: number }).port}`, me); a.relay.allow([friend]);
  await until('Freund da', () => a.here.has(friend)); assert.deepEqual(a.heard.filter((h) => h.includes(' ')), ['da ' + friend]); assert.deepEqual(asked, []);
  await assert.rejects(a.relay.dial(friend), code('abgelehnt'), 'Leitung zu jemand anderem'); await assert.rejects(a.relay.dial(friend), code('abgelehnt'), 'Leitung ohne Los'); assert.equal(asked.length, 1);
});

test('HTTP: Gesundheit, Seite, sonst nichts', async () => {
  const p = await proxy(); await pair(p.url); const file = fs.readdirSync(path.join(p.data, 'geraete'))[0];
  const h = await get(p.url, '/gesund'); assert.deepEqual([h.status, JSON.parse(h.body)], [200, { ok: true }]);
  const page = await get(p.url, '/koppeln'); assert.equal(page.status, 200); assert.match(page.body, /<title>Koppeln/); assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff'); assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal((await get(p.url, '/koppeln', { headers: { 'If-None-Match': page.headers.etag! } })).status, 304); assert.equal((await get(p.url, '/')).headers.location, '/koppeln');
  assert.equal((await get(p.url, '/koppeln.js')).status, 200); assert.equal((await get(p.url, '/koppeln/koppeln.js')).status, 200);
  for (const bad of ['/koppeln/..', '/koppeln/../start.cjs', '/koppeln/..%2f..%2fpackage.json', '/koppeln/..\\..\\x', '/koppeln/%2e%2e/x', '//etc/passwd', '/geheim.env', '/koppeln/geheim.env', '/geraete/' + file, '/koppeln/../geraete/' + file, '/data/geraete/' + file, '/' + file, '/geraet', '/%00', '/constructor']) assert.equal((await get(p.url, bad)).status, 404, bad);
  const full = folder(), none = await proxy(undefined, { pages: folder() }); fs.writeFileSync(path.join(full, 'start.html'), 'Erklärung'); assert.equal((await get((await proxy(undefined, { pages: full })).url, '/')).body, 'Erklärung'); assert.equal((await get(none.url, '/')).status, 404);
  assert.equal((await get(p.url, '/koppeln', { method: 'POST' })).status, 405); assert.equal((await raw(p.url, '/geraet', { Origin: 'https://boese.example' })).status, 403); assert.equal((await raw(p.url, '/sonst')).status, 404);
});

test('Ablage: Unbenutztes verschwindet nach 180 Tagen, Benutztes und Angemeldetes nicht', async () => {
  const dir = folder(), log: string[] = [], [old, on, now] = [createIdentity().id, createIdentity().id, createIdentity().id], file = (id: string) => path.join(dir, 'geraete', id + '.json');
  const s = new Store(dir, (l) => log.push(l)), today = Math.floor(Date.now() / DAY);
  for (const id of [old, on, now]) { const r = s.add(id); r.allow.add(old === id ? on : old); r.seen = today - (id === now ? 179 : 181); await s.save(r); }
  s.sweep((id) => id === on); await s.close();
  assert.deepEqual([old, on, now].map((id) => fs.existsSync(file(id))), [false, true, true]); assert.equal(JSON.parse(fs.readFileSync(file(on), 'utf8')).gesehen, today); assert.deepEqual(log, []);
});

test('Ablage: Nach einem Aussetzer der Platte wird alles nachgeholt und weiter gespeichert', async (t) => {
  const dir = folder(), sub = path.join(dir, 'geraete'), log: string[] = [], s = new Store(dir, (l) => log.push(l)), [a, b, c] = [1, 2, 3].map(() => { const r = s.add(createIdentity().id); r.allow.add(createIdentity().id); return r; });
  const saved = (): boolean[] => [a, b, c].map((r) => fs.existsSync(path.join(sub, r.id + '.json')));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fs.renameSync(sub, sub + '-weg'); await s.save(a); assert.equal(s.healthy, false);
  fs.renameSync(sub + '-weg', sub); await s.save(b); assert.equal(s.healthy, true); assert.deepEqual(saved(), [true, true, false]);
  t.mock.timers.tick(31_000); await s.save(c); assert.deepEqual(saved(), [true, true, true], 'auch nachdem der geplante Versuch nichts mehr zu tun fand'); assert.equal(log.length, 2);
});

test('Adressen und Absender', () => {
  for (const [given, wanted] of Object.entries({ 'werkbank-proxy.example.at': 'https://werkbank-proxy.example.at', ' https://P.example.at/koppeln#x ': 'https://p.example.at', 'http://p.example.at': 'https://p.example.at', 'p.example.at:8443': 'https://p.example.at:8443', 'localhost:3000': 'http://localhost:3000', 'http://127.0.0.1:1': 'http://127.0.0.1:1', 'https://localhost': 'https://localhost' })) assert.equal(normalizeProxy(given), wanted);
  for (const bad of ['', ' ', 'ftp://x.at', 'https://u:p@x.at', 'file:///c:/x', 'a b.at', 'javascript://x']) assert.equal(normalizeProxy(bad), undefined, bad);
  const from = (ip: string, xff?: string, hops = 0): string => ipOf({ socket: { remoteAddress: ip }, headers: { 'x-forwarded-for': xff } } as any, hops);
  assert.equal(from('::ffff:10.0.0.1'), '10.0.0.1'); assert.equal(from('10.0.0.1', '1.2.3.4'), '10.0.0.1'); assert.equal(from('10.0.0.1', '6.6.6.6, 1.2.3.4', 1), '1.2.3.4'); assert.equal(from('10.0.0.1', 'Unsinn', 1), '10.0.0.1');
  assert.equal(from('2001:db8:1:2:3:4:5:6'), from('2001:0db8:1:2::9')); assert.notEqual(from('2001:db8:1:2::1'), from('2001:db8:1:3::1')); assert.equal(from('::1'), '0:0:0:0');
});
