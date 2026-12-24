/** Einstellungen aus der Umgebung und die Zähler, mit denen der Proxy sich wehrt. */
import fs from 'node:fs';
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import { isAccessCode } from '@werkbank/remote/identity';
import { BEAT, DEAD } from '@werkbank/remote/protocol';
import { DEFAULT_PROXY, PUBLIC_CODE } from '@werkbank/remote/types';
import { capped } from './puffer';

/**
 * Für Abstände: läuft immer gleichmäßig weiter. Die Uhr des Rechners wird manchmal gestellt. Dann hielte ein Sprung zurück die Leitungen so lange an, wie er groß ist, und ein Sprung nach vorn
 * ließe alle Verbindungen auf einmal als tot gelten. Nach der Uhr gehen nur der Tag und das Ende einer Einladung, denn beides steht auch auf der Platte.
 */
export const clock = (): number => performance.now();

export interface Memory { /** Byte, 0 = unbekannt */ readonly max: number; /** Wie voll er ist, 0 bis 1. undefined = lässt sich nicht sagen */ used(): number | undefined }
export interface Config {
  port: number;
  /** Ordner für die Gerätedateien */
  data: string;
  /** Ordner mit der Seite /koppeln */
  pages: string;
  /** Unter diesen Namen ist der Proxy erreichbar; leer = der Name aus der Anfrage gilt */
  hosts: string[];
  /** Wer hinein will, muss einen davon kennen; leer = offen für alle. Mehrere, damit ein neuer gelten kann, bevor der alte wegfällt */
  codes: string[];
  /** Kennwort für die Seite /statistik; leer = es gibt sie nicht */
  password: string;
  /** Es ist der öffentliche Proxy der IT-Trail, den jede Werkbank voreingestellt hat. Nur dann steht das auch auf der Startseite */
  ours: boolean;
  /** So viele vertraute Proxys stehen davor (Caddy, nginx); 0 = X-Forwarded-For nicht beachten */
  hops: number;
  connections: number;
  connectionsPerIp: number;
  devices: number;
  newDevicesPerIp: number;
  /** Kennungen, die alle Geräte zusammen auf ihren Listen haben dürfen; sie liegen im Speicher und auf der Platte */
  ids: number;
  newIdsPerIp: number;
  loginsPerMinute: number;
  linesPerDevice: number;
  dialsPerMinute: number;
  triesPerInvite: number;
  invitesPerDevice: number;
  bytesPerDay: number;
  /** Was am Tag über die Leitungen einer Adresse geht; sind beide Enden dort, zählt es zweimal */
  bytesPerIp: number;
  /** Was der Proxy am Tag überhaupt durchreicht */
  bytesTotal: number;
  /** Obergrenze für alles, was zwischen zwei Leitungsenden wartet, über alle Leitungen */
  bufferTotal: number;
  /** So viel Byte in der Sekunde für die Leitungen einer Adresse */
  speedPerIp: number;
  /** Nur Tests ändern diese Zeiten */
  beat: number;
  dead: number;
  pickup: number;
  /** So lange muss es sehr eng sein, bevor auch gesunde Verbindungen gehen */
  patience: number;
  stall: number;
  memory: Memory;
  /** Socket mit begrenzten Puffern, undefined = geht hier nicht */
  capped: typeof capped;
  log(line: string): void;
}

export function config(env: Record<string, string | undefined>, pages: string): Config {
  const num = (k: string, std: number): number => {
    const v = env[k]?.trim();
    if (!v) return std;
    if (!/^\d+$/.test(v)) throw new Error(`${k} muss eine ganze Zahl sein`);
    return Number(v);
  };
  const speed = num('TEMPO_MB_JE_IP', 25);
  if (!speed) throw new Error('TEMPO_MB_JE_IP muss mindestens 1 sein: Mit 0 stünden alle Leitungen still, und niemand sähe, warum');
  const codes = (env.ZUGANGSCODE ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  // Nicht einfach übergehen: Ein vertippter Code ließe den Proxy sonst unbemerkt offen stehen
  if (!codes.every(isAccessCode)) throw new Error('ZUGANGSCODE: Jeder Code braucht 8 bis 64 Zeichen, nur Buchstaben ohne Umlaute, Ziffern und Satzzeichen, ohne Leerzeichen');
  const hosts = (env.HOSTNAMEN ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean), password = env.STATISTIK_KENNWORT?.trim() ?? '';
  // Den Zugangscode kennt jeder, der eingeladen wurde, den öffentlichen jeder
  if (password && (password.length < 12 || codes.includes(password))) throw new Error('STATISTIK_KENNWORT braucht mindestens 12 Zeichen und darf kein Zugangscode sein');
  const trust = env.VERTRAUTER_PROXY?.trim().toLowerCase() ?? '';
  return {
    port: num('PORT', 3000), data: env.DATEN_ORDNER || '/data', pages: env.SEITEN_ORDNER || pages,
    hosts, codes, password, ours: codes.includes(PUBLIC_CODE) || hosts.includes(new URL(DEFAULT_PROXY).host),
    hops: /^(ja|true)$/.test(trust) ? 1 : /^(nein|false)$/.test(trust) ? 0 : num('VERTRAUTER_PROXY', 0),
    connections: num('VERBINDUNGEN_GESAMT', 4000), connectionsPerIp: num('VERBINDUNGEN_JE_IP', 300),
    devices: num('GERAETE_GESAMT', 20_000), newDevicesPerIp: num('NEUE_GERAETE_JE_IP', 50),
    ids: num('KENNUNGEN_GESAMT', 500_000), newIdsPerIp: num('NEUE_KENNUNGEN_JE_IP', 5000),
    loginsPerMinute: num('ANMELDUNGEN_JE_MINUTE', 60), linesPerDevice: num('LEITUNGEN_JE_GERAET', 200), dialsPerMinute: num('ANWAHLEN_JE_MINUTE', 240),
    triesPerInvite: num('VERSUCHE_JE_EINLADUNG', 10), invitesPerDevice: num('EINLADUNGEN_JE_GERAET', 20),
    bytesPerDay: num('DATEN_GB_JE_TAG', 50) * 1024 ** 3, bytesPerIp: num('DATEN_GB_JE_IP', 100) * 1024 ** 3, bytesTotal: num('DATEN_GB_GESAMT', 500) * 1024 ** 3,
    bufferTotal: num('PUFFER_MB', 96) * 1024 ** 2, speedPerIp: speed * 1024 ** 2,
    beat: BEAT, dead: DEAD, pickup: 15_000, patience: 5000, stall: 120_000, memory: memoryOf('/sys/fs/cgroup/'), capped, log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  };
}

/**
 * Wie voll der Speicher des Containers ist. Dazu gehören die Puffer, die das Betriebssystem je Verbindung führt, siehe puffer.ts. Node weiß von ihnen nichts:
 * 40 MB standen im Proxy in der Schlange, 200 MB in diesen Puffern, und der Container wurde beendet.
 */
export function memoryOf(dir: string): Memory {
  const read = (f: string): string => fs.readFileSync(dir + f, 'utf8');
  // Jedes Mal neu gelesen: Sitebin kann die Grenze ändern, ohne den Container neu zu starten
  const limit = (): number => { try { return Number(read('memory.max')) || 0; } catch { return 0; } }; // kein Container, oder keiner mit cgroup v2
  return { get max() { return limit(); }, used: () => {
    const max = limit();
    if (!max) return undefined;
    try {
      const all = Number(read('memory.current')) || NaN;
      // Was nur Dateien zwischenspeichert, gibt das Betriebssystem von selbst wieder her
      const share = all < max / 2 ? all / max : (all - Number(/^file (\d+)/m.exec(read('memory.stat'))?.[1] ?? 0)) / max;
      return Number.isNaN(share) ? undefined : share;
    } catch { return undefined; }
  } };
}

/** Zählt je Schlüssel in festen Zeitfenstern. */
export class Rate {
  private seen = new Map<string, { n: number; until: number }>();
  constructor(private max: number, private span: number) {}
  take(key: string, n = 1): boolean {
    const now = clock(), old = this.seen.get(key), e = old && old.until > now ? old : { n: 0, until: now + this.span };
    if (e !== old) this.seen.set(key, e);
    if (e.n + n > this.max) return false;
    e.n += n;
    return true;
  }
  full(key: string): boolean { const e = this.seen.get(key); return !!e && e.until > clock() && e.n >= this.max; }
  sweep(): void { const now = clock(); for (const [k, e] of this.seen) if (e.until <= now) this.seen.delete(k); }
}

/** Was gerade belegt oder heute verbraucht ist: zusammen und je Adresse */
export class Tally {
  total = 0;
  private by = new Map<string, number>();
  of(key: string): number { return this.by.get(key) ?? 0; }
  add(key: string, n: number): void { this.total += n; const sum = this.of(key) + n; if (sum) this.by.set(key, sum); else this.by.delete(key); }
  /** Die Adresse mit dem meisten */
  get most(): [key: string, n: number] { let top: [string, number] = ['', 0]; for (const e of this.by) if (e[1] > top[1]) top = e; return top; }
  /** Jede Adresse baut bis zu n davon ab */
  drain(n: number): void { for (const [key, sum] of this.by) this.add(key, -Math.min(sum, n)); }
  clear(): void { this.total = 0; this.by.clear(); }
}
/** Dieser Teil der Plätze gehört Geräten, die neu sind, der Rest denen, die schon länger gekoppelt sind. Von der Tagesmenge bleibt derselbe Teil den Bekannten allein. */
export const FIFTH = 0.2;
/**
 * Welche Tagesmenge einer Adresse zusteht, damit es für alle reicht: höchstens each, sonst ein Teil von dem, was noch da ist. Je mehr schon weg ist, desto weniger bekommt jede,
 * und für die nächste bleibt immer etwas übrig. Wer neu ist, bekommt ein Drittel des Rests, und das letzte Fünftel zählt für ihn nicht mit.
 */
export const share = (each: number, all: number, used: number, known: boolean): number => Math.min(each, known ? all - used : (all * (1 - FIFTH) - used) / 3);

/** Zum Zählen gilt IPv6 je /48. Wer ein solches Netz hat, hat 65.536 Anschlüsse und könnte jede Grenze je Anschluss so oft ausschöpfen. */
export const siteOf = (ip: string): string => ip.split(':').slice(0, 3).join(':');
/** Der Anschluss des Absenders, bei IPv6 das /64. Gezählt wird er mit siteOf. */
export function ipOf(req: IncomingMessage, hops: number): string {
  let ip = req.socket.remoteAddress ?? '';
  // Von rechts: Nur was die eigenen Proxys angehängt haben, stimmt. Weiter links steht, was der Absender behauptet.
  const said = hops ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-hops)?.trim() : '';
  if (said && net.isIP(said)) ip = said;
  ip = ip.replace(/^::ffff:(?=\d+\.)/i, '').toLowerCase();
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('::'), left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const all = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}
