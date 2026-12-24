/**
 * Wie viel das Betriebssystem je Verbindung zwischenlagert. Von selbst nimmt Linux bis zu 6 MB zum Empfangen und 4 MB zum Senden, und das zählt zum Speicher des Containers: Hundert Leitungen,
 * auf denen es sich staut, beenden den Proxy, bevor ein Wächter etwas merkt. Mit festen Puffern ist der Verbrauch je Verbindung begrenzt, egal was am anderen Ende passiert.
 */
import type { Server } from 'node:http';

/** Linux verdoppelt das für die eigene Verwaltung. Der Webserver davor steht im selben Haus, dafür genügt es: gemessen 320 MB in der Sekunde über eine einzige Verbindung */
const SIZE = 64 * 1024;
/** Staut es sich auf einer Leitung, ist ein Puffer zum Empfangen voll und einer zum Senden */
export const PER_JAM = 4 * SIZE;

/**
 * Ein Socket zum Lauschen mit festen Puffern, jede angenommene Verbindung erbt sie. Node kennt die Einstellung nur für UDP. Darum sieht hier kurz ein UDP-Objekt auf denselben Socket;
 * es bleibt danach ungenutzt liegen, denn schlösse man es, wäre der Socket mit zu. undefined: Das geht hier nicht, dann lauscht der Proxy wie jedes andere Programm.
 */
export function capped(port: number): Parameters<Server['listen']>[0] | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const inner = (process as unknown as { binding(name: string): any }).binding, { TCP, constants } = inner('tcp_wrap'), { UDP } = inner('udp_wrap');
    let tcp = new TCP(constants.SERVER);
    if (tcp.bind6('::', port, 0)) { tcp.close(); tcp = new TCP(constants.SERVER); if (tcp.bind('0.0.0.0', port)) { tcp.close(); return undefined; } } // ohne IPv6 wie Node selbst
    const udp = new UDP(), size = (recv: boolean, n: number): number => udp.bufferSize(n, recv, {}) ?? Infinity;
    if (tcp.fd < 0 || udp.open(tcp.fd)) { tcp.close(); return undefined; }
    for (const recv of [true, false]) { size(recv, SIZE); if (size(recv, 0) > 2 * SIZE) { tcp.close(); return undefined; } }
    return tcp;
  } catch { return undefined; }
}
