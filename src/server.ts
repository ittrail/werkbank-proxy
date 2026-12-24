/** Der Proxy: weist Geräte aus, sagt ihnen, wer da ist, und hängt ihre Leitungen aneinander. Bauplan: docs/VERBINDUNGEN.md, Abschnitt 2. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { accessProof, deviceId, verifyFrom } from '@werkbank/remote/identity';
import { CLOSE, LOGIN_PURPOSE, MAX_CONTROL, MAX_FRAME, MAX_INVITE_MS, PATHS, PIECES, RELAY_PROTOCOL, readToProxy, type FromProxy, type RefusalCode, type ToProxy } from '@werkbank/remote/protocol';
import { FIFTH, Rate, Tally, clock, ipOf, siteOf, type Config } from './config';
import { Days } from './days';
import { Lines, type Conn } from './lines';
import { PER_JAM } from './puffer';
import { statistics, zoneOf } from './statistik';
import { PROOF, Store, isEmpty, type Rec } from './store';
import { pages, type Answer } from './web';

/** Ein angemeldetes Gerät */
interface Session { ws: WebSocket; ip: string; rec: Rec; /** hat seine Liste in dieser Verbindung schon geschickt; vorher gilt es nicht als da */ ready: boolean; /** wen ich ihm als anwesend gemeldet habe */ told: Set<string> }
export interface Stats { devices: number; lines: number; sockets: number; held: number; bytes: number; /** Geräte, deren Menge der Proxy sich heute merkt */ counted: number }
export interface Proxy { port: number; stats(): Stats; close(): Promise<void> }

/** Falsche Zugangscodes je Minute und Adresse, ebenso falsche Kennwörter für die Statistik. Eine Werkbank mit falschem Code versucht es nur alle paar Minuten. */
const WRONG_CODES_PER_MINUTE = 10;
/**
 * So viel dürfen die Geräte einer Adresse dem Proxy selbst in der Minute sagen, in Byte. Eine Nachricht zählt mit Aufschlag, eine Einladung mit einem großen, denn sie wird jedes Mal auf die Platte geschrieben.
 * 250 Geräte mit langen Listen ließen alle anderen sonst vier Sekunden auf jede Antwort warten. Ein ganzes Büro braucht nach einem Neustart keine 200 KB.
 */
const TALK_PER_MINUTE = 4 * 1024 ** 2, PER_MESSAGE = 512, PER_INVITE = 40 * 1024;
/** Anwahlen je Minute und Adresse. Zu jeder gehören zwei neue Verbindungen, zusammen rund 2 ms Rechenzeit; tausend sind ein Dreißigstel eines Kerns */
const DIALS_PER_SITE = 1000;
/** Einzeln ins Protokoll kommen in der Minute höchstens so viele Abweisungen, gezählt werden alle: Eine einzige Adresse schriebe sonst 86.400 Zeilen am Tag */
const LOGGED_PER_MINUTE = 10;
/** Netzverbindungen, die (noch) keine Werkbank sind: Seitenabrufe und offene Leitungen eines Webservers davor */
const PLAIN = 200;
/** Ab hier wird Speicher frei gemacht. Ein Gigabit in der Sekunde sind 125 MB, und zwischen zwei Blicken kann unter Last eine Sekunde vergehen: Bis 512 MB muss dafür Platz bleiben */
const FULL = 0.6, LOOK_MS = 100, /** Gestaute Leitungen kappen hilft nur, wenn in ihnen ein nennenswerter Teil des Speichers steckt */ WORTH = 0.05;
/** Erst ab hier und nur mit Abstand trennt er auch Verbindungen, auf denen sich nichts staut, und nach so vielen vergeblichen Versuchen gar nicht mehr */
const TIGHT = 0.8, PATIENCE = 3;
/** Lassen sich die Puffer des Betriebssystems nicht begrenzen, dürfen sich so viele Leitungen zugleich stauen: Mit je höchstens 10 MB passt auch das in 512 MB */
const JAMMED = 32, PER_JAM_LARGE = 10 * 1024 ** 2;
const LOGIN_MS = 10_000, /** Wer so lange bei der Anmeldung braucht, weicht dem Nächsten, wenn alle Plätze davor belegt sind */ SLOW_LOGIN_MS = 1000, MESSAGES_PER_MINUTE = 600, /** So viel darf auf einer Steuerverbindung liegen bleiben, bevor sie als tot gilt; die längste Nachricht hat 55 KB */ UNREAD = 256 * 1024;
const short = (id: string): string => id.slice(0, 4);

export async function startProxy(cfg: Config): Promise<Proxy> {
  const store = new Store(cfg.data, cfg.log), sessions = new Map<string, Session>(), conns = new Map<WebSocket, Conn>(), refused = new Map<string, number>(), days = new Days(cfg.data, cfg.log);
  /** Belegte Plätze: vor der Anmeldung, danach, und davon getrennt die der Geräte, die schon länger gekoppelt sind */
  const waiting = new Tally(), newer = new Tally(), older = new Tally(), porch = Math.ceil(cfg.connections / 10), places = cfg.connections - porch;
  const kick = (c: Conn): void => { c.in?.add(c.ip, -1); c.in = undefined; c.ws.close(CLOSE.limit); };
  /**
   * Sucht einen Platz und liefert, warum es keinen gibt. Solange etwas frei ist, bekommt es jeder. Ist alles belegt, muss einer weichen: Den Neuen gehört ein Fünftel, den Bekannten der Rest.
   * Haben die anderen mehr als ihren Teil, trifft es sie, sonst die eigenen. Und immer die Adresse mit den meisten Plätzen, sonst sperrten wenige Adressen alle anderen aus.
   */
  const seat = (ip: string, known: boolean): string => {
    const [mine, other, theirs] = known ? [older, newer, places * FIFTH] : [newer, older, places * (1 - FIFTH)];
    if (mine.of(ip) + other.of(ip) >= cfg.connectionsPerIp) return 'zu viele Verbindungen';
    if (mine.total + other.total < places) return '';
    const from = other.total > theirs ? other : mine, [big, n] = from.most;
    if (from === mine && n <= mine.of(ip) + 1) return 'Proxy voll';
    let last: Conn | undefined;
    for (const c of conns.values()) if (c.in === from && c.ip === big) last = c; // die jüngste: Was schon lange läuft, soll weiterlaufen
    if (last) { count('Platz abgegeben'); kick(last); }
    return '';
  };
  const minute = 60_000, logins = new Rate(cfg.loginsPerMinute, minute), dials = new Rate(cfg.dialsPerMinute, minute), dialing = new Rate(DIALS_PER_SITE, minute), messages = new Rate(MESSAGES_PER_MINUTE, minute), guesses = new Rate(WRONG_CODES_PER_MINUTE, minute), peeks = new Rate(WRONG_CODES_PER_MINUTE, minute), talk = new Rate(TALK_PER_MINUTE, minute), logged = new Rate(LOGGED_PER_MINUTE, minute), fresh = new Rate(cfg.newDevicesPerIp, 24 * 60 * minute), named = new Rate(cfg.newIdsPerIp, 24 * 60 * minute);
  const knows = (host: string, nonce: string, id: string, said: string): boolean => { const b = Buffer.from(said, 'base64url'); return cfg.codes.map((c) => accessProof(c, host, nonce, id)).filter((p) => p.length === b.length && timingSafeEqual(p, b)).length > 0; };
  /** Gemerkte Kennungen, eher zu hoch als zu niedrig; der Takt zählt nach */
  let ids = store.ids;
  const online = (id: string): boolean => sessions.has(id);
  /** Heute ist für dieses Gerät Schluss. Die Steuerverbindung geht mit zu, denn nur dann nennt die Werkbank den Grund; sonst stünde dort bis Mitternacht „Verbindet …“ */
  const over = (id: string, why: string): void => { const s = sessions.get(id); if (s && s.ws.readyState === s.ws.OPEN) { count(why); s.ws.close(CLOSE.limit); } };
  /** Welche Fehler schon im Protokoll stehen */
  const seen = new Set<string>();
  /** Ein Fehler beim Bearbeiten einer Verbindung kostet nur diese. Alles, was nicht zu einer gehört, beendet den Proxy weiterhin: Danach weiß niemand, was noch stimmt. */
  const failed = (e: unknown): void => {
    const x = e as Error, at = /[\w.-]+:\d+:\d+/.exec(String(x?.stack).split('\n').slice(1).join())?.[0] ?? '';
    // Kennungen, Schlüssel und Adressen gehören nicht ins Protokoll, auch nicht aus einem Fehlertext
    const text = `Fehler im Proxy: ${String(x?.message ?? e).replace(/[\w-]{16,}|\d+\.\d+\.\d+\.\d+|[\da-f]*:[\da-f:]+/gi, '…').slice(0, 200)} ${at}`;
    count('Fehler im Proxy');
    if (seen.size < 20 && !seen.has(text)) { seen.add(text); cfg.log(text); }
  };
  const guard = <A extends unknown[]>(ws: WebSocket, f: (...a: A) => unknown) => (...a: A): void => { try { f(...a); } catch (e) { failed(e); ws.terminate(); } };
  const lines = new Lines(cfg, days, (id) => store.known(id), over, guard, (a, b, invite) => {
    days.peak(sessions.size, lines.count);
    // Über eine Einladung fangen zwei neu an: Alte, nicht abgeholte Trennungen dürfen die neue Kopplung nicht gleich wieder aufheben
    if (invite) for (const [x, y] of [[a, b], [b, a]]) { const r = store.get(x); if (r?.gone.delete(y)) void store.save(r); }
  });
  const count = (why: string, n = 1): void => { if (!n) return; refused.set(why, (refused.get(why) ?? 0) + n); days.refuse(why, n); };
  const say = (s: { ws: WebSocket }, m: FromProxy): void => { if (s.ws.bufferedAmount > UNREAD) s.ws.terminate(); else s.ws.send(JSON.stringify(m)); };

  /* ---------------------------------------------------------------- Wer darf zu wem */

  /** Meldet jedem der beiden, ob der andere da ist, aber nur, wenn sich etwas geändert hat. */
  const presence = (a: string, b: string): void => {
    const sa = sessions.get(a), sb = sessions.get(b), on = !!sa?.ready && !!sb?.ready && store.mutual(a, b);
    for (const [s, other] of [[sa, b], [sb, a]] as const) if (s?.ready && s.told.has(other) !== on) { if (on) s.told.add(other); else s.told.delete(other); say(s, { t: 'anwesend', id: other, da: on }); }
  };
  const tellGone = (s: Session, from: Rec): void => say(s, { t: 'getrennt', id: from.id, beweis: from.gone.get(s.rec.id)?.proof });
  /** me lässt other nicht mehr durch: sofort kappen, und der andere erfährt es samt Beweis, sobald es geht. */
  const part = (me: Rec, other: string, proof?: string): void => {
    lines.cut(me.id, other);
    const o = store.get(other), s = sessions.get(other);
    sessions.get(me.id)?.told.delete(other); s?.told.delete(me.id);
    if (o?.gone.delete(me.id)) return void store.save(o); // Der andere hat zuerst getrennt, da gibt es nichts mehr zu sagen
    // Steht other gerade da und kennt mich nicht, erübrigt sich die Nachricht. Ist es weg, kann seine Liste veraltet sein.
    if (s?.ready && !o?.allow.has(me.id)) return;
    if (proof && (ids += PROOF) > cfg.ids) proof = undefined; // Für einen Beweis ist kein Platz mehr, für die Trennung selbst schon
    store.noteGone(me, other, proof);
    if (s?.ready) tellGone(s, me);
  };
  /** Erst wer etwas zu merken gibt, bekommt eine Datei. Sonst könnte jeder mit erfundenen Geräten die Platte füllen. */
  const room = (s: Session): boolean => !isEmpty(s.rec) || fresh.take(s.ip);
  const allow = (s: Session, list: string[], proofs: Record<string, string> = {}): void => {
    const me = s.rec, next = new Set(list.filter((id) => id !== me.id)), before = me.allow;
    const removed = [...before].filter((id) => !next.has(id)), added = [...next].filter((id) => !before.has(id));
    if (added.length) {
      if (!room(s)) { count('zu viele neue Geräte'); return s.ws.close(CLOSE.limit); }
      // Entferntes bleibt als Trennung liegen, deshalb zählt jede neue Kennung voll. Ohne Grenze wäre der Speicher voll, und nach dem Neustart gleich wieder
      if (ids + added.length > cfg.ids) { store.evict(online, 'ids', Math.max(added.length, cfg.ids / 100)); ids = store.ids; }
      if (ids + added.length > cfg.ids || !named.take(s.ip, added.length)) { count('zu viele neue Kennungen'); return s.ws.close(CLOSE.limit); }
      ids += added.length;
    }
    me.allow = next;
    for (const id of removed) part(me, id, proofs[id]);
    for (const id of added) me.gone.delete(id);
    if (removed.length || added.length) void store.save(me);
    for (const id of next) { const o = store.get(id); if (o?.gone.has(me.id)) tellGone(s, o); }
    s.ready = true;
    s.told = new Set([...next].filter((id) => sessions.get(id)?.ready && store.mutual(me.id, id)));
    say(s, { t: 'da', ids: [...s.told] });
    for (const id of next) presence(me.id, id);
  };

  /* ---------------------------------------------------------------- Leitungen */

  const connect = (s: Session, n: number, other: string, invite?: string): void => {
    const me = s.rec.id, o = sessions.get(other), no = (code: RefusalCode): void => { count('Anwahl: ' + code); say(s, { t: 'fehler', n, code }); };
    if (!o) return no('offline');
    const [mySpent, itsSpent] = [s, o].map((x) => lines.spent(x.rec.id, x.ip));
    if (mySpent) return over(me, mySpent);
    if (itsSpent) { over(other, itsSpent); return no('offline'); }
    if (!lines.free(me) || !lines.free(other) || !lines.freePair(me, other)) return no('ueberlastet');
    const [mine, theirs] = lines.open(me, other, invite);
    say(o, { t: 'anruf', id: me, key: theirs, invite });
    say(s, { t: 'leitung', n, id: other, key: mine });
  };
  const dial = (s: Session, m: { n: number; id?: string; invite?: string }): void => {
    const me = s.rec.id, no = (code: RefusalCode): void => { count('Anwahl: ' + code); say(s, { t: 'fehler', n: m.n, code }); };
    if (!dials.take(me) || !dialing.take(s.ip)) return no('ueberlastet');
    if (m.id) {
      if (m.id === me) return no('abgelehnt');
      // Ob es ein Gerät gibt, das mich nicht durchlässt, geht mich nichts an: gleiche Antwort wie bei einem unbekannten
      if (!store.mutual(me, m.id)) return no('nichtGekoppelt');
      return sessions.get(m.id)?.ready ? connect(s, m.n, m.id) : no('offline');
    }
    const found = store.invite(m.invite!);
    if (!found) return no('einladungUnbekannt');
    if (found.owner.id === me) return no('abgelehnt');
    if (!sessions.has(found.owner.id)) return no('offline');
    if (++found.invite.tries > cfg.triesPerInvite) { void store.dropInvite(found.owner, m.invite!); return no('einladungUnbekannt'); }
    void store.save(found.owner);
    connect(s, m.n, found.owner.id, m.invite);
  };
  const invite = async (s: Session, m: { n: number; invite: string; ttl: number }): Promise<void> => {
    const found = store.invite(m.invite), known = found?.owner === s.rec;
    if ((found && !known) || !m.ttl) return say(s, { t: 'fehler', n: m.n, code: 'abgelehnt' }); // Wer eine fremde Nummer mitliest, darf sie nicht übernehmen
    if (!known) for (const no of s.rec.invites.keys()) store.invite(no); // wirft Abgelaufene hinaus
    if (!known && (s.rec.invites.size >= cfg.invitesPerDevice || !room(s))) return say(s, { t: 'fehler', n: m.n, code: 'ueberlastet' });
    await store.putInvite(s.rec, m.invite, Date.now() + Math.min(m.ttl, MAX_INVITE_MS));
    say(s, { t: 'ok', n: m.n }); // erst jetzt übersteht sie einen Neustart
  };

  /* ---------------------------------------------------------------- Steuerverbindung */

  const handle = (s: Session, m: ToProxy): void => {
    switch (m.t) {
      case 'erlaubt': return allow(s, m.ids, m.getrennt);
      case 'quittung': { const o = store.get(m.id); if (o?.gone.delete(s.rec.id)) void store.save(o); return; }
      case 'waehlen': case 'einladungWaehlen': return dial(s, m);
      case 'einladung': return void invite(s, m).catch(guard(s.ws, (e) => { throw e; }));
      case 'einladungZu': if (s.rec.invites.has(m.invite)) void store.dropInvite(s.rec, m.invite); return;
      default: s.ws.close(CLOSE.protocol);
    }
  };
  const greet = (conn: Conn, host: string): void => {
    const { ws, ip } = conn;
    const nonce = randomBytes(32).toString('base64url'), timer = setTimeout(guard(ws, () => bye(CLOSE.denied, 'keine Anmeldung')), LOGIN_MS);
    const bye = (code: number, why: string, id?: string): void => { clearTimeout(timer); count('Anmeldung: ' + why); if (id && logged.take('')) cfg.log(`${short(id)} abgewiesen: ${why}`); ws.close(code); };
    ws.on('close', () => clearTimeout(timer));
    say({ ws }, { t: 'frage', v: RELAY_PROTOCOL, nonce });
    ws.once('message', (data, binary) => {
      if (ws.readyState !== ws.OPEN) return; // schon abgewiesen
      const m = binary ? undefined : readToProxy(String(data));
      if (m?.t !== 'anmeldung') return bye(CLOSE.protocol, 'unverständlich');
      if (m.v !== RELAY_PROTOCOL) return bye(CLOSE.version, 'andere Version');
      if (m.host !== host || (cfg.hosts.length && !cfg.hosts.includes(host))) return bye(CLOSE.denied, 'falscher Hostname');
      const spki = Buffer.from(m.spki, 'base64url');
      let id = '';
      try { id = deviceId(spki); } catch { /* kein brauchbarer Schlüssel */ }
      if (id !== m.id || !verifyFrom(spki, LOGIN_PURPOSE, [host, nonce, id], Buffer.from(m.sig, 'base64url'))) return bye(CLOSE.denied, 'falsche Unterschrift', m.id);
      const known = store.known(id);
      if (cfg.codes.length) {
        // Ein Gerät, das schon länger hier ist, zählt für sich: Hinter einer Adresse im Mobilfunk stehen Hunderte. Wechselt der öffentliche Code, sperrten ihre alten Fassungen sonst alle anderen dort mit aus
        const who = known ? id : ip;
        // Erst die Zahl der Fehlversuche, dann der Code: Sonst ließe sich trotz Sperre weiterraten
        if (guesses.full(who)) return bye(CLOSE.limit, 'zu viele falsche Zugangscodes', id);
        if (!m.zugang) return bye(CLOSE.access, 'kein Zugangscode', id);
        if (!knows(host, nonce, id, m.zugang)) { guesses.take(who); return bye(CLOSE.access, 'falscher Zugangscode', id); }
      }
      if (!store.get(id) && store.recs.size >= cfg.devices) store.evict(online, 'devices', Math.max(1, cfg.devices / 100));
      if (!store.get(id) && store.recs.size >= cfg.devices) return bye(CLOSE.limit, 'zu viele Geräte', id);
      const spent = lines.spent(id, ip, known);
      if (spent) return bye(CLOSE.limit, spent, id);
      // Wer sich nur neu verbindet, bekommt seinen alten Platz
      const old = conns.get(sessions.get(id)?.ws as WebSocket), was = old?.in;
      if (was) { was.add(old!.ip, -1); old!.in = undefined; }
      const full = seat(ip, known);
      if (full) { if (was) { was.add(old!.ip, 1); old!.in = was; } return bye(CLOSE.limit, full, id); }
      clearTimeout(timer);
      waiting.add(ip, -1); conn.in = known ? older : newer; conn.in.add(ip, 1);
      welcome(ws, ip, id);
    });
  };
  const welcome = (ws: WebSocket, ip: string, id: string): void => {
    const old = sessions.get(id), rec = store.get(id) ?? store.add(id), s: Session = { ws, ip, rec, ready: false, told: new Set() };
    sessions.set(id, s); days.peak(sessions.size, lines.count);
    // Wer mich schon als anwesend kennt, merkt vom Wechsel nichts; die neue Verbindung schickt gleich ihre Liste
    old?.ws.close(CLOSE.replaced);
    store.seenToday(rec);
    ws.on('message', (data, binary) => {
      if (ws.readyState !== ws.OPEN || sessions.get(id) !== s) return;
      if (!messages.take(id)) return ws.close(CLOSE.limit);
      if (!talk.take(ip, (data as Buffer).length + PER_MESSAGE)) { count('zu viele Nachrichten'); return ws.close(CLOSE.limit); }
      const m = binary ? undefined : readToProxy(String(data));
      if (m?.t === 'einladung' && !talk.take(ip, PER_INVITE)) { count('zu viele Einladungen'); return ws.close(CLOSE.limit); }
      if (m) handle(s, m); else ws.close(CLOSE.protocol);
    });
    ws.on('close', () => {
      if (sessions.get(id) !== s) return;
      sessions.delete(id);
      for (const other of rec.allow) presence(id, other);
      store.forget(rec);
    });
    say(s, { t: 'willkommen' });
  };

  /* ---------------------------------------------------------------- HTTP und Annahme */

  const sockets = (maxPayload: number, closeTimeout: number): WebSocketServer => { const o = { noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload, closeTimeout, ...PIECES }; return new WebSocketServer(o); };
  const control = sockets(MAX_CONTROL, 5000), piped = sockets(MAX_FRAME, 10_000);
  /** Der Browser fragt selbst nach dem Kennwort und schickt es bei jedem Abruf mit. Der Name dazu ist egal. */
  const look = (req: IncomingMessage): Answer => {
    // Das Kennwort soll nie offen über eine Leitung gehen: Ohne TLS davor wird gar nicht erst danach gefragt, außer auf dem eigenen PC
    if (cfg.hops ? String(req.headers['x-forwarded-proto'] ?? '').split(',').at(-1)?.trim() !== 'https' : !/^(::1|(::ffff:)?127\..+)$/.test(req.socket.remoteAddress ?? '')) return { status: 403, head: {}, body: 'Nur über https\nOnly over https\n' };
    const ip = siteOf(ipOf(req, cfg.hops)), said = /^Basic ([\w+/=]+)$/i.exec(req.headers.authorization ?? '')?.[1], hash = (s: string): Buffer => createHash('sha256').update(s).digest();
    if (peeks.full(ip)) return { status: 429, head: { 'Retry-After': '60' }, body: 'Zu viele falsche Kennwörter. In einer Minute geht es wieder.\nToo many wrong passwords. Try again in a minute.\n' };
    if (!said || !timingSafeEqual(hash(Buffer.from(said, 'base64').toString('utf8').split(':').slice(1).join(':')), hash(cfg.password))) {
      if (said) { peeks.take(ip); count('Statistik: falsches Kennwort'); }
      return { status: 401, head: { 'WWW-Authenticate': 'Basic realm="Werkbank-Proxy", charset="UTF-8"' }, body: 'Kennwort nötig\nPassword required\n' };
    }
    days.peak(sessions.size, lines.count);
    return { status: 200, head: { 'Content-Type': 'text/html; charset=utf-8' }, body: statistics(days.all, cfg.bytesTotal, cfg.ours) };
  };
  const web = pages(cfg.pages, () => store.healthy, cfg.ours, cfg.password ? look : undefined);
  const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 10_000 }, (req, res) => {
    try { web(req, res); } catch (e) {
      failed(e);
      if (res.headersSent) res.destroy(); else res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }).end('Fehler im Proxy\n');
    }
  });
  /** Bricht der Proxy eine Verbindung ab, dann ganz: Sonst hält das Betriebssystem, was es nicht mehr losgeworden ist, noch minutenlang im Speicher. Nach einem ordentlichen Ende geht das nicht mehr, dann bliebe sie für immer offen. */
  const drop = (s: Socket): void => { if (s.writableEnded) s.destroy(); else s.resetAndDestroy(); };
  /** Ab jetzt eine Werkbank: ws bricht nur mit destroy() ab */
  const crisp = (s: Socket): void => { plain.delete(s); const close = s.destroy.bind(s); let hard = false; s.destroy = (e) => { if (hard || s.writableEnded) return close(e); hard = true; return s.resetAndDestroy(); }; };
  // Muss jemand weichen, dann die älteste: Bestellt einer tausend Seiten und holt sie nicht ab, trifft es ihn selbst, und eine Werkbank kommt immer durch
  const plain = new Set<Socket>();
  server.on('connection', (s: Socket) => { plain.add(s); s.on('close', () => plain.delete(s)); if (plain.size > PLAIN) for (const old of plain) { drop(old); plain.delete(old); break; } });
  let closing = false;

  const accept = (ws: WebSocket, ip: string, where: Tally): Conn => {
    const conn: Conn = { ws, ip, since: clock(), heard: clock(), in: where }, alive = (): void => { conn.heard = clock(); };
    conns.set(ws, conn); where.add(ip, 1);
    // Alles, was auf dieser Verbindung ankommt, läuft durch diese eine Stelle, auch was lines.ts daran hängt
    const emit = ws.emit.bind(ws); ws.emit = (...a: Parameters<typeof emit>): boolean => { guard(ws, emit)(...a); return true; };
    ws.on('message', alive).on('ping', alive).on('pong', alive).on('error', () => {}); // auf jeden Fehler folgt ein 'close'
    ws.on('close', () => { conns.delete(ws); conn.in?.add(ip, -1); conn.in = undefined; });
    return conn;
  };
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => { try { upgrade(req, socket, head); } catch (e) { failed(e); socket.destroy(); } });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const path = (req.url ?? '').split('?')[0], ip = siteOf(ipOf(req, cfg.hops));
    const no = (status: number, why?: string): void => { if (why) count(why); socket.once('finish', () => socket.destroy()); socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); };
    socket.on('error', () => {});
    // Werkbank ist kein Browser. Eine fremde Webseite soll den Proxy nicht über die Rechner ihrer Besucher benutzen.
    if (req.headers.origin) return no(403, 'Browser');
    if (path !== PATHS.control && !path.startsWith(PATHS.line)) return no(404);
    if (closing) return no(503);
    if (path === PATHS.control) {
      if (!logins.take(ip)) return no(429, 'zu viele Anmeldungen');
      if (waiting.total >= porch) {
        let first: Conn | undefined;
        for (const c of conns.values()) if (c.in === waiting) { first = c; break; }
        if (!first || clock() - first.since < SLOW_LOGIN_MS) return no(503, 'Proxy voll');
        kick(first);
      }
      if (waiting.of(ip) >= Math.min(cfg.connectionsPerIp, Math.ceil(porch / 2))) return no(429, 'zu viele Verbindungen');
      return control.handleUpgrade(req, socket, head, (ws) => { crisp(socket as Socket); greet(accept(ws, ip, waiting), (req.headers.host ?? '').toLowerCase()); });
    }
    const end = lines.find(path.slice(PATHS.line.length));
    if (!end) return no(404, 'Schlüssel ungültig');
    const full = seat(ip, end.known);
    if (full) return no(429, full);
    const join = end.take();
    piped.handleUpgrade(req, socket, head, (ws) => { crisp(socket as Socket); join(accept(ws, ip, end.known ? older : newer)); });
  };

  /* ---------------------------------------------------------------- Takt */

  const beat = setInterval(() => {
    const now = clock();
    lines.sweep(); lines.forget((id) => !!store.get(id));
    for (const { ws, heard } of conns.values()) {
      if (ws.isPaused) conns.get(ws)!.heard = now; // Angehalten kann man nichts hören; ob es weitergeht, prüft lines.sweep
      else if (now - heard > cfg.dead) ws.terminate();
      else if (ws.readyState === ws.OPEN) ws.ping();
    }
  }, cfg.beat);
  const tidy = setInterval(() => { for (const r of [logins, guesses, peeks, dials, dialing, messages, talk, logged, fresh, named]) r.sweep(); ids = store.ids; days.peak(sessions.size, lines.count); void days.save(); }, minute);
  const small = cfg.capped(cfg.port);
  /** zuletzt eingegriffen, wie voll es da war, zuletzt nicht sehr eng, so oft vergeblich gesunde Verbindungen getrennt */
  let blind = false, acted = 0, before = 0, calm = clock(), tries = 0;
  const watch = setInterval(() => {
    const extra = small ? 0 : lines.jammed - JAMMED, used = cfg.memory.used(), now = clock();
    if (extra > 0) count('Speicher knapp', lines.relieve(extra));
    if (used === undefined && !blind) { blind = true; cfg.log('Achtung: Speichergrenze des Containers nicht lesbar. Der Proxy merkt nicht, wenn es knapp wird'); }
    if (used === undefined || used < TIGHT) calm = now;
    if (used === undefined || used < FULL) { if (now - acted > minute) tries = 0; return; }
    if (lines.jammed * (small ? PER_JAM : PER_JAM_LARGE) + lines.held > cfg.memory.max * WORTH) {
      // Freigegebener Speicher erscheint verzögert. Der nächste Griff kommt erst, wenn der vorige gewirkt haben müsste, es sei denn, es wird trotzdem mehr
      if (now - acted < 1000 && used < before + 0.03) return;
      count('Speicher knapp', lines.relieve());
    } else {
      // Es staut sich nichts Nennenswertes. Woher der Speicher kommt, ist unklar: Vielleicht räumt Node nur später auf, vielleicht liegt es an den Verbindungen. Erst wenn es lange sehr eng ist, gehen einige
      if (tries > PATIENCE || now - Math.max(acted, calm) < cfg.patience * 2 ** tries) return;
      if (used < before - 0.02) tries = 0; // es hat geholfen
      if (tries++ === PATIENCE) return cfg.log(`Achtung: Der Speicher bleibt zu ${Math.round(used * 100)} % voll, obwohl sich nichts staut. An den Verbindungen liegt es nicht, es wird keine mehr getrennt`);
      const by = new Tally(); for (const c of conns.values()) by.add(c.ip, 1);
      const [big, n] = by.most; let k = Math.ceil(n / 10);
      count('Speicher knapp', k);
      for (const c of conns.values()) if (c.ip === big && k-- > 0) c.ws.terminate();
    }
    acted = now; before = used;
    for (const s of plain) if (s.writableLength) drop(s); // Seiten, die jemand nicht abholt
  }, LOOK_MS);
  const pace = setInterval(() => lines.pace(), 50);
  let reported = 0;
  const hourly = setInterval(() => {
    store.sweep(online);
    const s = stats(), no = [...refused].map(([why, n]) => `${n}x ${why}`).join(', ');
    if (s.devices || no) cfg.log(`${s.devices} Geräte da, ${s.lines} Leitungen, ${Math.round((s.bytes - reported) / 1024 ** 2)} MB in der letzten Stunde${no ? `; abgewiesen: ${no}` : ''}`);
    reported = s.bytes; refused.clear();
  }, 60 * minute);
  store.sweep(online);
  const stats = (): Stats => ({ devices: sessions.size, lines: lines.count, sockets: conns.size, held: lines.held, bytes: lines.bytes, counted: lines.counted });

  await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(small ?? cfg.port, () => { server.off('error', fail); ok(); }); });
  const { port } = server.address() as AddressInfo;
  cfg.log(`läuft auf Port ${port}, ${store.recs.size} Geräte bekannt`);
  const { max } = cfg.memory;
  if (max) cfg.log(`Speicher ${Math.round(max / 1024 ** 2)} MB, ab ${Math.round(max * FULL / 1024 ** 2)} MB werden gestaute Leitungen gekappt`);
  cfg.log(small ? 'Puffer des Betriebssystems sind je Verbindung begrenzt' : `Achtung: Die Puffer des Betriebssystems lassen sich hier nicht begrenzen. Zum Schutz dürfen sich höchstens ${JAMMED} Leitungen zugleich stauen`);
  // Eine Zeitzone, die es nicht gibt, gilt in Node still als UTC
  const zone = zoneOf();
  cfg.log(`Heute ist der ${days.today.date}, ein Tag beginnt um Mitternacht nach ${zone}`);
  if (process.env.TZ && zone.toLowerCase() !== process.env.TZ.toLowerCase()) cfg.log(`Achtung: Die Zeitzone ${process.env.TZ} aus TZ gibt es hier nicht`);

  return {
    port, stats,
    async close() {
      if (closing) return;
      closing = true;
      for (const t of [beat, tidy, hourly, watch, pace]) clearInterval(t);
      lines.close();
      for (const ws of conns.keys()) ws.close(CLOSE.ending);
      const down = new Promise<void>((r) => server.close(() => r())), late = setTimeout(() => { for (const ws of conns.keys()) ws.terminate(); server.closeAllConnections(); }, 1500);
      server.closeIdleConnections();
      await down; clearTimeout(late);
      await store.close(); await days.save();
      cfg.log('beendet');
    },
  };
}
