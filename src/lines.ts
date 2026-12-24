/** Leitungen: je zwei WebSockets, die der Proxy aneinanderhängt. Er liest nichts, er reicht nur durch, und zwar nicht schneller, als der Langsamere kann. */
import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { CLOSE, GO } from '@werkbank/remote/protocol';
import { Tally, clock, share, type Config } from './config';
import type { Day, Days } from './days';

export interface Conn { ws: WebSocket; ip: string; since: number; /** letztes Lebenszeichen */ heard: number; /** wo dieser Platz zählt; keiner mehr, wenn er schon vergeben ist */ in?: Tally }
interface Side { id: string; key: string; /** schon länger gekoppelt */ known: boolean; conn?: Conn; /** wartet auf dem Weg zu diesem Ende */ held: number; /** seit wann ununterbrochen etwas wartet */ jam: number; /** zuletzt ging hier etwas weiter */ moved: number; /** was dieses Ende zuletzt geschickt hat, läuft mit der Zeit ab, Stand von at */ sent: number; at: number }
interface Line { sides: [Side, Side]; invite?: string; timer?: NodeJS.Timeout; /** Ein Ende hat ordentlich geschlossen, der Rest läuft noch aus */ closing: boolean; over: boolean }

const HIGH = 128 * 1024, LOW = 32 * 1024;
/** Auch ein Stück von einem Byte belegt Speicher; ohne Aufschlag wäre die Grenze mit Winzlingen zu unterlaufen */
const OVERHEAD = 512;
/** So viele Leitungen zwischen denselben zwei Geräten. Zwei genügen, dazu kommt, was nach einem Netzwechsel noch nicht als tot erkannt ist. */
const PER_PAIR = 32;

/** So viel darf eine Adresse auf einmal schicken, in Sekunden ihres Tempos, und so viel kommt von einer Leitung ungefähr nach, wenn sie weitermachen darf */
const BURST = 0.1, PIECE = 64 * 1024;
const lately = (s: Side, now: number): number => s.sent * Math.exp((s.at - now) / 1000);

export class Lines {
  /** Wartet gerade insgesamt */
  held = 0;
  /** Seit dem Start durchgereicht */
  bytes = 0;
  private keys = new Map<string, { line: Line; i: 0 | 1 }>();
  private all = new Map<string, Set<Line>>();
  /** Heute, je Gerät und je Adresse. Was alle zusammen verbraucht haben, weiß days, auch nach einem Neustart */
  private used = new Map<string, number>();
  private sites = new Tally();
  private day = '';
  /** Was die Adressen gerade geschickt haben. Es läuft mit ihrem Tempo wieder ab */
  private flow = new Tally();
  /** Diese Enden machen Pause, weil ihre Adresse zu schnell war */
  private slowed = new Map<WebSocket, { line: Line; from: Side; to: Side; sites: string[] }>();
  private ticked = clock();

  constructor(private cfg: Config, private days: Days, private known: (id: string) => boolean, /** Für dieses Gerät ist heute Schluss */ private over: (id: string, why: string) => void, private guard: <A extends unknown[]>(ws: WebSocket, f: (...a: A) => unknown) => (...a: A) => void, private paired: (a: string, b: string, invite?: string) => void) {}

  get count(): number { let n = 0; for (const s of this.all.values()) n += s.size; return n / 2; }
  /** So viele Geräte haben heute etwas auf der Rechnung */
  get counted(): number { return this.used.size; }
  /** Darf dieses Gerät noch eine Leitung haben? */
  free(id: string): boolean { return (this.all.get(id)?.size ?? 0) < this.cfg.linesPerDevice; }

  /** Dürfen die beiden noch eine haben? Sonst könnte eine Gegenstelle allein ein Gerät für alle anderen besetzen. */
  freePair(a: string, b: string): boolean { let n = 0; for (const l of this.all.get(a) ?? []) if (l.sides.some((s) => s.id === b)) n++; return n < PER_PAIR; }

  /** Legt eine Leitung an und liefert je Ende einen Schlüssel, der kurz und genau einmal gilt. */
  open(a: string, b: string, invite?: string): [string, string] {
    const side = (id: string): Side => ({ id, key: randomBytes(32).toString('base64url'), known: this.known(id), held: 0, jam: 0, moved: clock(), sent: 0, at: 0 });
    const line: Line = { sides: [side(a), side(b)], invite, closing: false, over: false };
    line.timer = setTimeout(() => this.end(line, CLOSE.notPicked), this.cfg.pickup);
    line.sides.forEach((s, i) => { this.keys.set(s.key, { line, i: i as 0 | 1 }); (this.all.get(s.id) ?? this.all.set(s.id, new Set()).get(s.id)!).add(line); });
    return [line.sides[0].key, line.sides[1].key];
  }
  /** Zu wem ein Schlüssel gehört. take löst ihn ein: Danach gibt es ihn nicht mehr, auch wenn die Verbindung nicht zustande kommt. */
  find(key: string): { known: boolean; take(): (conn: Conn) => void } | undefined {
    const k = this.keys.get(key);
    return k && { known: k.line.sides[k.i].known, take: () => { this.keys.delete(key); return (conn) => this.join(k.line, k.i, conn); } };
  }

  private join(line: Line, i: 0 | 1, conn: Conn): void {
    if (line.over) return conn.ws.terminate();
    const [a, b] = line.sides, other = line.sides[1 - i];
    line.sides[i].conn = conn;
    conn.ws.pause();
    conn.ws.on('close', (code) => this.closed(line, i, code));
    if (!other.conn) return;
    clearTimeout(line.timer);
    this.paired(a.id, b.id, line.invite);
    this.pipe(line, a, b); this.pipe(line, b, a);
    for (const s of line.sides) { s.moved = clock(); s.conn!.ws.send(GO); s.conn!.ws.resume(); }
  }

  private pipe(line: Line, from: Side, to: Side): void {
    const src = from.conn!, dst = to.conn!, sites = [...new Set([src.ip, dst.ip])], burst = this.cfg.speedPerIp * BURST;
    src.ws.on('message', (data: Buffer, binary) => {
      if (line.over || line.closing) return;
      if (dst.ws.readyState !== dst.ws.OPEN) return src.ws.pause(); // drüben wird gerade aufgelegt, gleich ist die Leitung zu Ende
      if (!binary) return this.end(line, CLOSE.protocol);
      if (!this.charge(line, data.length)) return this.end(line, CLOSE.limit);
      const cost = data.length + OVERHEAD, now = clock();
      from.sent = lately(from, now) + cost; from.at = now;
      if (!to.held) to.jam = to.moved = now;
      to.held += cost; this.held += cost;
      if (to.held > HIGH || this.held > this.cfg.bufferTotal) src.ws.pause();
      for (const ip of sites) { this.flow.add(ip, cost); if (this.flow.of(ip) > burst) { src.ws.pause(); this.slowed.set(src.ws, { line, from, to, sites }); } }
      dst.ws.send(data, { binary: true }, this.guard(dst.ws, () => {
        if (line.over) return; // end() hat schon abgerechnet
        to.held -= cost; this.held -= cost; to.moved = clock();
        if (src.ws.isPaused) { dst.heard = to.moved; if (to.held <= LOW && !this.slowed.has(src.ws)) src.ws.resume(); } // Nimmt der Empfänger nach einem Stau wieder ab, lebt er
        if (line.closing && !to.held) this.end(line, 1000);
      }));
    });
  }

  /**
   * Läuft zwanzigmal in der Sekunde. Eine Adresse mit hunderten vollen Leitungen beschäftigt den Proxy sonst je Runde über 100 ms lang, und so lange wartet jeder andere auf jedes Zeichen.
   * Weiter dürfen nur so viele, wie das Tempo hergibt, und zuerst, wer zuletzt am wenigsten geschickt hat. Hinter einer Adresse im Mobilfunk stehen Hunderte, und wer nur tippt, soll nichts merken.
   */
  pace(): void {
    const now = clock(), burst = this.cfg.speedPerIp * BURST, soon = new Tally();
    this.flow.drain(this.cfg.speedPerIp * Math.min(1000, now - this.ticked) / 1000); this.ticked = now;
    for (const [ws, { line, to, sites }] of [...this.slowed].sort((a, b) => lately(a[1].from, now) - lately(b[1].from, now))) {
      if (!line.over && sites.some((ip) => this.flow.of(ip) + soon.of(ip) >= burst)) continue;
      this.slowed.delete(ws);
      if (line.over) continue;
      for (const ip of sites) soon.add(ip, PIECE);
      if (to.held <= LOW) ws.resume();
    }
  }

  private closed(line: Line, i: 0 | 1, code: number): void {
    if (line.over || line.closing) return void (line.closing && this.end(line, 1000));
    const other = line.sides[1 - i];
    if ((code !== 1000 && code !== 1005) || !other.conn || !other.held) return this.end(line, code === 1000 || code === 1005 ? 1000 : CLOSE.broken);
    // Was schon unterwegs ist, kommt noch an. Was das andere Ende noch schickt, will niemand mehr.
    line.closing = true;
    other.conn.ws.resume();
  }

  private end(line: Line, code: number, hard = false): void {
    if (line.over) return;
    line.over = true; clearTimeout(line.timer);
    for (const s of line.sides) {
      this.keys.delete(s.key); this.held -= s.held;
      const set = this.all.get(s.id); set?.delete(line); if (!set?.size) this.all.delete(s.id);
      if (!s.conn) continue;
      if (hard) s.conn.ws.terminate(); else { s.conn.ws.close(code); s.conn.ws.resume(); } // angehalten käme die Antwort auf das Schließen nie an
    }
  }
  /** Kappt sofort alles zwischen zwei Geräten. */
  cut(a: string, b: string): void { for (const l of this.all.get(a) ?? []) if (l.sides.some((s) => s.id === b)) this.end(l, CLOSE.broken, true); }

  /** Räumt Leitungen, auf denen etwas wartet und nichts mehr weitergeht. */
  sweep(): void {
    const now = clock(), old = now - this.cfg.stall;
    for (const set of this.all.values()) for (const l of set) if (l.sides.some((s) => s.held && s.moved < old)) this.end(l, CLOSE.broken, true);
  }

  /**
   * Der Speicher wird knapp: Kappt Leitungen, auf denen es sich staut. Zuerst trifft es die Adressen mit den meisten davon, bei Gleichstand
   * Geräte, die neu sind. Ein langsames Handy staut auch, kommt aber erst danach an die Reihe. Liefert, wie viele es waren.
   */
  relieve(count?: number): number {
    const full = this.stuck, sites = new Tally();
    for (const l of full) for (const s of l.sides) sites.add(s.conn!.ip, 1);
    const rank = (l: Line): number => Math.max(...l.sides.map((s) => sites.of(s.conn!.ip))) + (l.sides.every((s) => s.known) ? 0 : 0.5);
    const out = [...full].sort((a, b) => rank(b) - rank(a)).slice(0, count ?? Math.ceil(full.size / 4));
    for (const l of out) this.end(l, CLOSE.limit, true);
    return out.length;
  }
  /** Hier wartet seit einer halben Sekunde ununterbrochen etwas. Dann sind auch die Puffer des Betriebssystems voll. */
  private get stuck(): Set<Line> { const old = clock() - 500, out = new Set<Line>(); for (const set of this.all.values()) for (const l of set) if (l.sides.some((s) => s.held && s.jam < old)) out.add(l); return out; }
  get jammed(): number { return this.stuck.size; }

  /** Warum für dieses Gerät an dieser Adresse heute Schluss ist, sonst '' */
  spent(id: string, ip: string, known = this.known(id), day = this.days.today): string {
    const all = day.bytes, site = this.today(day).of(ip), { bytesPerDay, bytesPerIp, bytesTotal } = this.cfg;
    if ((this.used.get(id) ?? 0) >= bytesPerDay) return 'Tagesmenge je Gerät';
    return site >= bytesPerIp ? 'Tagesmenge je Adresse' : site >= share(bytesPerIp, bytesTotal, all, known) ? 'Tagesmenge insgesamt' : '';
  }
  private today({ date }: Day): Tally { if (date !== this.day) { this.day = date; this.used.clear(); this.sites.clear(); } return this.sites; }
  private charge(line: Line, n: number): boolean {
    const day = this.days.today, sites = this.today(day); // nur einmal nach der Uhr fragen, das hier läuft für jedes Stück
    this.bytes += n; day.bytes += n;
    for (const s of line.sides) { this.used.set(s.id, (this.used.get(s.id) ?? 0) + n); sites.add(s.conn!.ip, n); }
    let ok = true;
    for (const s of line.sides) { const why = this.spent(s.id, s.conn!.ip, s.known, day); if (why) { ok = false; this.over(s.id, why); } }
    return ok;
  }
  /** Wer über eine Einladung nur einmal da war, braucht keinen Platz. Seine Menge steht weiter bei seiner Adresse. */
  forget(keep: (id: string) => boolean): void { for (const id of this.used.keys()) if (!keep(id) && !this.all.has(id)) this.used.delete(id); }

  close(): void { for (const set of [...this.all.values()]) for (const l of [...set]) this.end(l, CLOSE.ending); }
}
