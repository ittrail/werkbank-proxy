/** Die paar Seiten des Proxys. Alles liegt ab dem Start im Speicher: Eine Adresse wird nur nachgeschlagen, nie zu einem Pfad gemacht. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PATHS } from '@werkbank/remote/protocol';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8', webmanifest: 'application/manifest+json',
};
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
interface Page { body: Buffer; type: string; tag: string }

export interface Answer { status: number; head: Record<string, string>; body: string }
/** Steht nur auf den Seiten des öffentlichen Proxys. Wer selbst einen betreibt, sagt damit nichts zu, was er nicht hält. */
const OURS = /[ \t]*<!--nur-ittrail-->[^]*?<!--\/nur-ittrail-->\r?\n?/g;

/** stats antwortet auf /statistik; ohne stats gibt es die Seite nicht */
export function pages(dir: string, healthy: () => boolean, ours: boolean, stats?: (req: IncomingMessage) => Answer): (req: IncomingMessage, res: ServerResponse) => void {
  const found = new Map<string, Page>();
  const walk = (sub: string): void => {
    let list: fs.Dirent[] = [];
    try { list = fs.readdirSync(path.join(dir, sub), { withFileTypes: true }); } catch { return; } // ohne Seiten vermittelt der Proxy trotzdem
    for (const e of list) {
      const rel = sub + e.name, type = TYPES[path.extname(e.name).slice(1).toLowerCase()];
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) walk(rel + '/');
      else if (e.isFile() && type) { let body = fs.readFileSync(path.join(dir, rel)); if (!ours && rel.endsWith('.html')) body = Buffer.from(body.toString('utf8').replace(OURS, '')); found.set('/' + rel, { body, type, tag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"` }); }
    }
  };
  walk('');
  const pair = found.get(PATHS.pair + '.html'), home = found.get('/start.html');

  return (req, res) => {
    const url = (req.url ?? '/').split('?')[0];
    const send = (status: number, head: Record<string, string>, body: Buffer | string = ''): void => {
      const data = typeof body === 'string' ? Buffer.from(body) : body; // nie eine Kopie: Wer viele Seiten bestellt und nicht abholt, füllte damit den Speicher
      res.writeHead(status, { ...HEADERS, ...head, ...(status === 304 ? {} : { 'Content-Length': data.length }) });
      res.end(req.method === 'HEAD' || status === 304 ? undefined : data);
    };
    const text = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
    req.resume();
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { ...text, Allow: 'GET, HEAD', Connection: 'close' }, 'Nicht erlaubt\n');
    if (url === PATHS.health) { const ok = healthy(); return send(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify({ ok })); }
    if (stats && url === '/statistik') { const a = stats(req); return send(a.status, { ...text, ...a.head }, a.body); }
    if (url === '/' && !home && pair) return send(302, { ...text, Location: PATHS.pair });
    // Die Seite darf ihre Dateien neben sich (/koppeln.css) oder unter sich (/koppeln/koppeln.css) suchen
    const page = url === '/' ? home : url === PATHS.pair || url === PATHS.pair + '/' ? pair : found.get(url) ?? (url.startsWith(PATHS.pair + '/') ? found.get(url.slice(PATHS.pair.length)) : undefined);
    if (!page) return send(404, text, 'Nicht gefunden\n');
    const head = { 'Content-Type': page.type, 'Cache-Control': page.type.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600', ETag: page.tag };
    if (req.headers['if-none-match'] === page.tag) return send(304, head);
    send(200, head, page.body);
  };
}
