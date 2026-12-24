/**
 * Trägt Zugangscodes und Kennwort in die Compose-Datei ein. Wer hinein darf, steht dort sichtbar in einer Zeile, nur die Werte kommen erst beim Bauen dazu:
 *   ZUGANGSCODE: "{öffentlicher Code}, {eigener Code}"
 * Eine leere Zeile heißt offen für alle. Fehlt ein Wert, gibt es keine Datei: Eine halb ausgefüllte sperrte beim Ausliefern Leute aus, und eine ohne Codes machte den Proxy unbemerkt auf.
 */
const PUBLIC = '{öffentlicher Code}', OWN = '{eigener Code}', PASSWORD = '{Kennwort}';
const good = (c) => /^[!-+\--~]{8,64}$/.test(c), list = (s) => s.split(',').map((c) => c.trim()).filter(Boolean);
const line = (name) => new RegExp(`^( +${name}: )"([^"\\n]*)"$`, 'm');

/** Ein $ darin hielten Docker Compose und ähnliche Programme für eine Variable. Die Meldungen nennen nur Art und Datei, nie den Wert. */
const check = (what, s, ok, rule) => { if (s.includes('$')) throw new Error(`${what} enthält ein $. Das kann in einer Compose-Datei als Variable gelten, nimm ein anderes Zeichen`); if (!ok) throw new Error(`${what} ist unbrauchbar: ${rule}`); };

/** shared = der öffentliche Code, own = Inhalt der Datei mit dem eigenen, password = der mit dem Kennwort. Liefert den fertigen Text, oder keinen und warum. says nennt nur Arten, nie Werte. */
export function fill(compose, { shared, own = '', password = '', files = {} }) {
  const row = compose.match(line('ZUGANGSCODE')), page = compose.match(line('STATISTIK_KENNWORT'));
  if (!row || !page) throw new Error('In der Compose-Datei fehlt die Zeile ZUGANGSCODE oder STATISTIK_KENNWORT');
  const kinds = [], codes = [], parts = list(row[2]), others = parts.filter((p) => p !== PUBLIC && p !== OWN);
  if (parts.includes(PUBLIC)) { kinds.push('der öffentliche (steckt in jeder Werkbank)'); codes.push(shared); }
  if (others.length) { kinds.push(others.length > 1 ? `${others.length} weitere, die in der Compose-Datei stehen` : 'ein weiterer, der in der Compose-Datei steht'); codes.push(...others); }
  if (parts.includes(OWN)) {
    if (!list(own).length) return { says: 'Der eigene Zugangscode fehlt' };
    if (list(own).includes(shared)) throw new Error('Der eigene Zugangscode ist der öffentliche. Mit dem nächsten Wechsel wärst du ausgesperrt');
    kinds.push('der eigene'); codes.push(...list(own));
  }
  const at = (f) => (f ? ` (${f})` : ''), mine = parts.includes(OWN) ? list(own) : [];
  for (const c of codes) check(mine.includes(c) ? `Der eigene Zugangscode${at(files.own)}` : c === shared ? 'Der öffentliche Zugangscode' : 'Ein weiterer Zugangscode in der Compose-Datei', c, good(c), '8 bis 64 Zeichen, nur Buchstaben ohne Umlaute, Ziffern und Satzzeichen, ohne Leerzeichen');
  const secret = page[2] === PASSWORD ? password.trim() : page[2];
  if (secret) check(`Das Kennwort für die Statistik${at(files.password)}`, secret, /^[ -~]{12,64}$/.test(secret) && !codes.includes(secret), '12 bis 64 Zeichen, nur Buchstaben ohne Umlaute, Ziffern, Satzzeichen und Leerzeichen, und kein Zugangscode');
  const text = compose.replace(line('ZUGANGSCODE'), (_, k) => k + JSON.stringify(codes.join(','))).replace(line('STATISTIK_KENNWORT'), (_, k) => k + JSON.stringify(secret));
  return { text, says: `${codes.length ? `Zugang nur mit Code. Es gelten: ${kinds.join(', ')}` : 'Zugang OFFEN FÜR ALLE, ohne Code'}. Statistikseite: ${secret ? 'mit Kennwort' : 'aus'}` };
}
