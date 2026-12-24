/** Der Bau trägt ein, wer hinein darf. Alle Codes hier sind erfunden, und die Dateien im Benutzerordner rührt kein Test an. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { PUBLIC_CODE } from '@werkbank/remote/types';
import { config } from '../src/config';
import { fill } from '../zugang.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bauen-')); after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const real = fs.readFileSync('sitebin-container-compose.yaml', 'utf8'), OWN = 'erfunden-eigener-1', PASSWORD = 'erfundenes Kennwort!';
const value = (text: string, name: string): string => JSON.parse(text.match(new RegExp(`^ +${name}: (".*")$`, 'm'))![1]);
/** Die Compose-Datei mit einer anderen Zeile für die Codes */
const says = (codes: string): string => real.replace(/ZUGANGSCODE: ".*"/, `ZUGANGSCODE: "${codes}"`);

test('Bauen: Öffentlicher und eigener Code gelten nebeneinander, und die Ausgabe nennt keinen Wert', () => {
  const at = path.join(dir, 'paket'), own = path.join(dir, 'code.txt'), pass = path.join(dir, 'kennwort.txt'), compose = path.join(at, 'sitebin-container-compose.yaml');
  const run = (): string => {
    // Auch der Benutzerordner zeigt ins Leere: Selbst ein Fehler im Skript fände die echten Dateien nicht
    const r = spawnSync(process.execPath, ['bauen.mjs', `--nach=${at}`], { encoding: 'utf8', env: { ...process.env, USERPROFILE: dir, HOME: dir, ZUGANGSCODE_DATEI: own, STATISTIK_DATEI: pass } });
    assert.equal(r.status, 0, r.stderr); return r.stdout + r.stderr;
  };
  fs.writeFileSync(own, OWN + '\r\n'); fs.writeFileSync(pass, PASSWORD + '\n');
  const out = run(), text = fs.readFileSync(compose, 'utf8');
  assert.equal(value(text, 'ZUGANGSCODE'), `${PUBLIC_CODE},${OWN}`); assert.equal(value(text, 'STATISTIK_KENNWORT'), PASSWORD);
  assert.match(out, /Zugang nur mit Code\. Es gelten: der öffentliche .*, der eigene\. Statistikseite: mit Kennwort/); for (const secret of [PUBLIC_CODE, OWN, PASSWORD]) assert.ok(!out.includes(secret));
  assert.ok(fs.existsSync(path.join(at, 'app/start.cjs'))); assert.ok(!fs.readFileSync(path.join(at, 'app/start.cjs'), 'utf8').includes(OWN));
  // Fehlt der eigene Code, bleibt auch keine alte Compose-Datei liegen, die jemand ausliefern könnte
  fs.writeFileSync(pass, 'mit-$HOME-drin'); const r = spawnSync(process.execPath, ['bauen.mjs', `--nach=${at}`], { encoding: 'utf8', env: { ...process.env, USERPROFILE: dir, HOME: dir, ZUGANGSCODE_DATEI: own, STATISTIK_DATEI: pass } });
  assert.equal(r.status, 1); assert.match(r.stderr, /^Abgebrochen: Das Kennwort .*enthält ein \$.*KEINE Compose-Datei/); assert.ok(!(r.stdout + r.stderr).includes('HOME')); assert.ok(!fs.existsSync(compose)); fs.writeFileSync(pass, PASSWORD);
  fs.rmSync(own); assert.match(run(), /Der eigene Zugangscode fehlt .*KEINE Compose-Datei/); assert.ok(!fs.existsSync(compose)); assert.ok(fs.existsSync(path.join(at, 'app/start.cjs')));
});

test('Bauen: Was gilt, steht in der Compose-Datei, und der Bau sagt es', () => {
  const o = { shared: PUBLIC_CODE, own: OWN };
  const change = fill(says('{öffentlicher Code}, der-alte-oeffentliche, {eigener Code}'), o); assert.equal(value(change.text!, 'ZUGANGSCODE'), `${PUBLIC_CODE},der-alte-oeffentliche,${OWN}`); assert.match(change.says, /der öffentliche .*, ein weiterer, der in der Compose-Datei steht, der eigene/);
  const mine = fill(says('{eigener Code}'), { ...o, own: 'erfunden-neu-1, erfunden-alt-1' }); assert.equal(value(mine.text!, 'ZUGANGSCODE'), 'erfunden-neu-1,erfunden-alt-1'); assert.ok(!mine.says.includes('öffentliche'));
  const open = fill(says(''), o); assert.equal(value(open.text!, 'ZUGANGSCODE'), ''); assert.match(open.says, /OFFEN FÜR ALLE/); assert.match(open.says, /Statistikseite: aus/); assert.equal(value(open.text!, 'STATISTIK_KENNWORT'), '');
  assert.equal(fill(says('{eigener Code}'), { ...o, own: ' ' }).text, undefined);
  assert.throws(() => fill(real, { ...o, own: PUBLIC_CODE }), /ist der öffentliche/); assert.throws(() => fill(real, { ...o, own: 'kurz' }), (e: Error) => /unbrauchbar/.test(e.message) && !e.message.includes('kurz')); assert.throws(() => fill('services:', o), /fehlt die Zeile/);
  // Was auf dem Server nicht taugt, fällt schon hier auf, mit Art und Datei, nie mit dem Wert
  const files = { own: 'C:/code.txt', password: 'C:/statistik.txt' }, bad = (x: object, why: RegExp, secret: string): void => { assert.throws(() => fill(real, { ...o, password: PASSWORD, files, ...x }), (e: Error) => { assert.match(e.message, why); assert.ok(!e.message.includes(secret), e.message); return true; }); };
  bad({ own: 'mit-$HOME-drin' }, /eigene Zugangscode \(C:\/code\.txt\) enthält ein \$/, 'HOME'); bad({ password: 'mit-$HOME-drin' }, /Kennwort für die Statistik \(C:\/statistik\.txt\) enthält ein \$/, 'HOME');
  bad({ password: 'zu-kurz' }, /Kennwort .*12 bis 64 Zeichen/, 'zu-kurz'); bad({ password: 'mit-ümlaut-darin' }, /Kennwort .*Umlaute/, 'darin'); bad({ own: OWN, password: OWN }, /Kennwort .*kein Zugangscode/, OWN);
  // Ungebaut hochgeladen startet der Proxy nicht, statt mit einem Code zu laufen, den jeder nachlesen kann
  assert.throws(() => config({ ZUGANGSCODE: value(real, 'ZUGANGSCODE') }, ''), /ZUGANGSCODE/);
});
