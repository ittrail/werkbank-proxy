/** Die Seite /statistik: heute, gestern, 30 Tage, Monate, Abweisungen. Fertiges HTML ohne Skript und ohne style-Attribute, denn die Content-Security-Policy erlaubt beides nicht. */
import { FIFTH } from './config';
import type { Day } from './days';

type Lang = 'de' | 'en';
const SPAN = 30, /** Höhe der Zeichenfläche und Platz darüber für die Beschriftung, in Pixel */ TALL = 180, HEAD = 28;
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/** Eigene Namen und Zahlen statt Intl: Ein Node ohne volle Sprachdaten schriebe sonst englische Monate in die deutsche Fassung */
const MONTHS = { de: 'Januar,Februar,März,April,Mai,Juni,Juli,August,September,Oktober,November,Dezember'.split(','), en: 'January,February,March,April,May,June,July,August,September,October,November,December'.split(',') };
const figure = (n: number, l: Lang, digits = 0): string => { const [whole, part] = n.toFixed(digits).replace(/\.0+$/, '').split('.'); return whole.replace(/\B(?=(\d{3})+$)/g, l === 'de' ? '.' : ',') + (part ? (l === 'de' ? ',' : '.') + part : ''); };
/** Nach welcher Uhr der Proxy geht. Eine unbekannte Zone in TZ ergibt UTC, manche Fassungen von Node nennen dann gar keine */
export const zoneOf = (): string => { try { return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };

/** Warum der Proxy jemanden abweist, in Worten. Was hier fehlt, steht so da, wie es gezählt wurde. */
const WHY: Record<string, [string, string]> = {
  'Anwahl: offline': ['Gegenstelle war gerade nicht da', 'The other side was not there'], 'Anwahl: nichtGekoppelt': ['Gegenstelle ist nicht gekoppelt', 'The other side is not connected'], 'Anwahl: einladungUnbekannt': ['Einladung abgelaufen oder unbekannt', 'Invitation expired or unknown'],
  'Anwahl: ueberlastet': ['Zu viele Leitungen oder Anwahlen eines Geräts', 'Too many lines or calls from one device'], 'Anwahl: abgelehnt': ['Unzulässige Anwahl', 'Call not allowed'],
  'Anmeldung: kein Zugangscode': ['Kein Zugangscode', 'No access code'], 'Anmeldung: falscher Zugangscode': ['Falscher oder alter Zugangscode', 'Wrong or old access code'], 'Anmeldung: zu viele falsche Zugangscodes': ['Zu viele falsche Zugangscodes von einer Adresse', 'Too many wrong access codes from one address'],
  'Anmeldung: keine Anmeldung': ['Angeklopft und nie angemeldet', 'Knocked and never signed in'], 'Anmeldung: unverständlich': ['Unverständliche Anmeldung', 'Sign-in made no sense'], 'Anmeldung: andere Version': ['Andere Version des Protokolls', 'Different protocol version'],
  'Anmeldung: falscher Hostname': ['Unter einem fremden Namen angesprochen', 'Addressed by a foreign name'], 'Anmeldung: falsche Unterschrift': ['Falsche Unterschrift', 'Wrong signature'], 'Anmeldung: zu viele Geräte': ['Geräteliste voll', 'Device list full'],
  'Anmeldung: zu viele Verbindungen': ['Zu viele Verbindungen von einer Adresse', 'Too many connections from one address'], 'zu viele Verbindungen': ['Zu viele Verbindungen von einer Adresse', 'Too many connections from one address'],
  'Anmeldung: Proxy voll': ['Alle Plätze belegt', 'All places taken'], 'Proxy voll': ['Alle Plätze belegt', 'All places taken'], 'Platz abgegeben': ['Platz an eine andere Adresse abgegeben', 'Gave up a place to another address'],
  'Anmeldung: Tagesmenge je Gerät': ['Tagesmenge eines Geräts erreicht', 'Daily amount of one device used up'], 'Tagesmenge je Gerät': ['Tagesmenge eines Geräts erreicht', 'Daily amount of one device used up'],
  'Anmeldung: Tagesmenge je Adresse': ['Tagesmenge einer Adresse erreicht', 'Daily amount of one address used up'], 'Tagesmenge je Adresse': ['Tagesmenge einer Adresse erreicht', 'Daily amount of one address used up'],
  'Anmeldung: Tagesmenge insgesamt': ['Tagesmenge des Proxys knapp oder erreicht', 'Daily amount of the proxy low or used up'], 'Tagesmenge insgesamt': ['Tagesmenge des Proxys knapp oder erreicht', 'Daily amount of the proxy low or used up'],
  'zu viele Anmeldungen': ['Zu viele Anmeldungen von einer Adresse', 'Too many sign-ins from one address'], 'zu viele neue Geräte': ['Zu viele neue Geräte von einer Adresse', 'Too many new devices from one address'], 'zu viele neue Kennungen': ['Zu viele neue Kennungen von einer Adresse', 'Too many new device IDs from one address'],
  'zu viele Nachrichten': ['Zu viele Nachrichten von einer Adresse', 'Too many messages from one address'], 'zu viele Einladungen': ['Zu viele Einladungen von einer Adresse', 'Too many invitations from one address'], 'Schlüssel ungültig': ['Leitung mit ungültigem Schlüssel', 'Line with an invalid key'],
  Browser: ['Aufruf aus einem Browser', 'Call from a browser'], 'Statistik: falsches Kennwort': ['Falsches Kennwort für diese Seite', 'Wrong password for this page'], 'Speicher knapp': ['Speicher knapp, Leitungen gekappt', 'Short of memory, lines cut'], 'Fehler im Proxy': ['Fehler im Proxy, siehe Protokoll', 'Error in the proxy, see its log'],
};

const amount = (bytes: number, l: Lang): string => {
  const units = ['MB', 'GB', 'TB']; let n = bytes / 1024 ** 2, u = 0;
  while (n >= 1000 && u < 2) { n /= 1024; u++; }
  return `${figure(n, l, n >= 100 || !u ? 0 : 1)}&nbsp;${units[u]}`;
};
/** Die nächste glatte Zahl darüber, damit an der Achse keine krummen stehen */
const nice = (bytes: number): number => { let unit = 1024 ** 2; while (bytes / unit > 1000) unit *= 1024; const n = Math.max(bytes / unit, unit > 1024 ** 2 ? 1 : 10), ten = 10 ** Math.floor(Math.log10(n)); return unit * ten * [1, 2, 3, 4, 6, 8, 10].find((x) => x * ten >= n)!; };
const dateOf = (d: string): Date => { const [y, m, day] = d.split('-').map(Number); return new Date(y, m - 1, day); };
const key = (d: Date): string => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

export function statistics(all: Day[], limit: number, ours: boolean): string {
  const today = all.at(-1)!, from = dateOf(today.date), by = new Map(all.map((d) => [d.date, d]));
  const days = Array.from({ length: SPAN }, (_, i) => { const date = key(new Date(from.getFullYear(), from.getMonth(), from.getDate() - SPAN + 1 + i)); return by.get(date) ?? { date, bytes: 0, devices: 0, lines: 0, refused: {} }; });
  const top = nice(Math.max(...days.map((d) => d.bytes))), peak = days.reduce((a, b) => (b.bytes > a.bytes ? b : a));
  const months = new Map<string, { bytes: number; devices: number }>();
  for (const d of all.toReversed()) { const k = d.date.slice(0, 7), m = months.get(k) ?? { bytes: 0, devices: 0 }; months.set(k, { bytes: m.bytes + d.bytes, devices: Math.max(m.devices, d.devices) }); }
  const used = today.bytes / limit, zone = esc(zoneOf());

  const page = (l: Lang): { plates: string; body: string } => {
    const t = (de: string, en: string): string => (l === 'de' ? de : en), num = (n: number): string => figure(n, l), parts = (d: string): [string, string, number] => { const [y, m, day] = d.split('-').map(Number); return [String(y), MONTHS[l][m - 1], day]; };
    const short = (d: string): string => { const [, m, day] = parts(d); return l === 'de' ? `${day}.${Number(d.slice(5, 7))}.` : `${day} ${m.slice(0, 3)}`; }, long = (d: string): string => { const [y, m, day] = parts(d); return `${day}${l === 'de' ? '.' : ''} ${m} ${y}`; }, sum = (b: number): string => amount(b, l);
    const many = (n: number, one: string, more: string): string => `${num(n)} ${n === 1 ? one : more}`, devices = (n: number): string => many(n, t('Gerät', 'device'), t('Geräte', 'devices')), lines = (n: number): string => many(n, t('Leitung', 'line'), t('Leitungen', 'lines'));
    const slot = 100 / SPAN, x = (n: number): string => `${Math.round(n * 1000) / 1000}%`;
    const bars = days.map((d, i) => {
      const h = d.bytes ? Math.max(2, Math.round((d.bytes / top) * TALL)) : 0;
      // Unten ragt jede Säule 6 Pixel hinaus und wird dort abgeschnitten, so ist sie nur oben rund
      return `<g class="tag"><title>${short(d.date)} ${sum(d.bytes)}, ${devices(d.devices)}, ${lines(d.lines)}</title><rect class="feld" x="${x(i * slot)}" width="${x(slot)}" height="${TALL}"/>${h ? `<rect class="balken" x="${x(i * slot + slot * 0.17)}" y="${TALL - h}" width="${x(slot * 0.66)}" height="${h + 6}" rx="4"/>` : ''}</g>`;
    }).join('');
    const marks = [29, 22, 15, 8, 1].map((i) => `<text class="achse" x="${x(i === 29 ? 100 : i === 1 ? slot * 1.17 : (i + 0.5) * slot)}" y="${HEAD + TALL + 20}" text-anchor="${i === 29 ? 'end' : i === 1 ? 'start' : 'middle'}">${i === 29 ? t('heute', 'today') : short(days[i].date)}</text>`).join('');
    const grid = [1, 0.5].map((f) => `<line class="hilfe" x2="100%" y1="${HEAD + TALL * (1 - f)}" y2="${HEAD + TALL * (1 - f)}"/><text class="achse" y="${HEAD + TALL * (1 - f) + 15}">${sum(top * f)}</text>`).join('');
    const label = peak.bytes ? t(`Säulen für 30 Tage. Am meisten waren es am ${long(peak.date)} mit ${sum(peak.bytes)}.`, `Columns for 30 days. The busiest was ${long(peak.date)} with ${sum(peak.bytes)}.`) : t('In den letzten 30 Tagen ging nichts über den Proxy.', 'Nothing went through the proxy in the last 30 days.');
    const table = (caption: string, head: string[], rows: string[][]): string => `<table><caption>${caption}</caption><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows.map(([first, ...rest]) => `<tr><th scope="row">${first}</th>${rest.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const why = new Map<string, [number, number]>();
    for (const d of days) for (const [k, n] of Object.entries(d.refused)) { const name = WHY[k]?.[l === 'de' ? 0 : 1] ?? k, s = why.get(name) ?? [0, 0]; why.set(name, [s[0] + (d === today ? n : 0), s[1] + n]); }
    const share = figure(used * 100, l, used < 0.1 ? 1 : 0) + (l === 'de' ? '&nbsp;%' : '%');
    const state = used >= 1 ? t('Die Tagesgrenze ist erreicht. Bis Mitternacht nimmt der Proxy niemanden mehr an.', 'The daily limit is reached. The proxy accepts nobody until midnight.') : used >= 1 - FIFTH ? t(`Ab ${sum(limit * (1 - FIFTH))} kommen heute nur noch Geräte hinein, die schon länger gekoppelt sind.`, `Beyond ${sum(limit * (1 - FIFTH))}, only devices that have been connected for longer get in today.`) : '';
    return {
      plates: [[t('Heute', 'Today'), today.bytes], [t('Gestern', 'Yesterday'), days[SPAN - 2].bytes], [parts(today.date)[1], months.get(today.date.slice(0, 7))!.bytes]].map(([name, n]) => `<div class="schild"><dt>${name}</dt><dd>${sum(n as number)}</dd></div>`).join(''),
      body: `
    <section class="grenze">
      <h2>${t('Tagesgrenze', 'Daily limit')}</h2>
      <p>${t(`Heute sind ${sum(today.bytes)} von ${sum(limit)} verbraucht, also ${share}. Am meisten zugleich da: ${devices(today.devices)}, ${lines(today.lines)}.`, `Today ${sum(today.bytes)} of ${sum(limit)} have been used, which is ${share}. Most at once: ${devices(today.devices)}, ${lines(today.lines)}.`)}</p>
      <svg class="messer" height="12" aria-hidden="true"><rect class="spur" width="100%" height="12" rx="6"/><rect class="balken" width="${x(today.bytes ? Math.min(100, Math.max(used * 100, 1.2)) : 0)}" height="12" rx="6"/></svg>${state ? `
      <p class="hinweis">${state}</p>` : ''}
    </section>
    <section class="verlauf">
      <h2>${t('Die letzten 30 Tage', 'The last 30 days')}</h2>
      <svg class="saeulen" height="${HEAD + TALL + 28}" role="img" aria-label="${label.replace(/&nbsp;/g, ' ')}">${grid}<text class="meist" x="100%" y="${HEAD - 10}" text-anchor="end">${peak.bytes ? `${t('Am meisten:', 'Busiest:')} ${short(peak.date)} ${sum(peak.bytes)}` : ''}</text><svg y="${HEAD}" height="${TALL}">${bars}</svg><line class="grund" x2="100%" y1="${HEAD + TALL}" y2="${HEAD + TALL}"/>${marks}</svg>
      <details><summary>${t('Als Tabelle', 'As a table')}</summary>${table(t('Je Tag: Menge und die meisten zugleich', 'Per day: amount and the most at once'), t('Tag,Menge,Geräte,Leitungen', 'Day,Amount,Devices,Lines').split(','), days.toReversed().map((d) => [short(d.date), sum(d.bytes), num(d.devices), num(d.lines)]))}</details>
    </section>
    <section>
      <h2>${t('Monate', 'Months')}</h2>
      ${table(t('Menge und die meisten Geräte zugleich', 'Amount and the most devices at once'), t('Monat,Menge,Geräte', 'Month,Amount,Devices').split(','), [...months].map(([k, m]) => [`${MONTHS[l][Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`, sum(m.bytes), num(m.devices)]))}
    </section>
    <section>
      <h2>${t('Abgewiesen', 'Turned away')}</h2>
      ${why.size ? table(t('Wie oft und warum', 'How often and why'), t('Grund,Heute,30 Tage', 'Reason,Today,30 days').split(','), [...why].sort((a, b) => b[1][1] - a[1][1]).map(([k, [a, b]]) => [esc(k), num(a), num(b)])) : `<p>${t('In den letzten 30 Tagen niemand.', 'Nobody in the last 30 days.')}</p>`}
    </section>
    <p class="klein quelle">${t(`Gezählt wird seit ${long(all[0].date)}, nur in Summen. Ein Tag beginnt um Mitternacht (${zone}).`, `Counted since ${long(all[0].date)}, as totals only. A day begins at midnight (${zone}).`)}</p>`,
    };
  };
  const [de, en] = [page('de'), page('en')];
  return `<!DOCTYPE html>
<html lang="de" data-seite="statistik">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Werkbank-Proxy: Verkehr heute und in 30 Tagen</title>
<meta name="title-en" content="Werkbank proxy: traffic today and in 30 days">
<meta name="description" content="Wie viel Verkehr heute, gestern, in den letzten 30 Tagen und je Monat über diesen Proxy ging, und warum er jemanden abgewiesen hat.">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#3E5246">
<link rel="icon" type="image/png" href="werkbank.png">
<link rel="stylesheet" href="koppeln.css">
<link rel="stylesheet" href="statistik.css">
<script src="koppeln.js"></script>
</head>
<body>
<a class="sprung js" href="#inhalt"><span lang="de">Zum Inhalt springen</span><span lang="en">Skip to content</span></a>
<header class="kopf">
  <p class="marke"><img src="werkbank.png" alt="" width="34" height="34">Werkbank</p>
  <div class="sprache js" role="group" aria-label="Sprache, Language"><button type="button" lang="de">Deutsch</button><button type="button" lang="en">English</button></div>
</header>
<main class="tafel" id="inhalt" tabindex="-1">
  <h1><span lang="de">Verkehr über den Proxy</span><span lang="en">Traffic through the proxy</span></h1>
  <div class="wand zahlen"><dl lang="de">${de.plates}</dl><dl lang="en">${en.plates}</dl></div>
  <article class="inhalt" lang="de">${de.body}
  </article>
  <article class="inhalt" lang="en">${en.body}
  </article>
</main>
<footer class="fuss"><span>${ours ? 'IT-Trail GmbH' : 'Werkbank-Proxy'}</span>${ours ? '<a href="https://www.ittrail.at/impressum">Impressum</a><a href="https://www.ittrail.at/datenschutz">Datenschutz</a>' : ''}</footer>
</body>
</html>`;
}
