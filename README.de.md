# Werkbank-Proxy

Über ihn finden die Geräte von [Werkbank](https://github.com/ittrail/werkbank) einander: PCs, Rechner ohne Bildschirm und Handys. Er weist Geräte aus, sagt ihnen, wer da ist, und hängt ihre Leitungen aneinander.
Eine Datei, eine Bibliothek (`ws`), keine Datenbank. Der Bauplan steht im Repo `werkbank` in [`docs/VERBINDUNGEN.md`](https://github.com/ittrail/werkbank/blob/main/docs/VERBINDUNGEN.md), Abschnitt 2.

**Website:** <https://werkbank.ittrail.at> · **English:** [README.md](README.md) · [Sicherheit](SECURITY.md) · [Mitarbeiten](CONTRIBUTING.md) ·
[Änderungen](CHANGELOG.md)

## Brauchst du einen eigenen?

Voreingestellt ist in Werkbank der öffentliche Proxy, den die IT-Trail GmbH betreibt (`werkbank-proxy.ittrail.cloud`). Er bleibt bis auf Weiteres online, kann
aber jederzeit offline gehen. Eine Garantie für den Betrieb gibt es nicht. Wer unabhängig sein will, betreibt mit diesem Repo einen eigenen.

## Bauen

Du brauchst Node.js ab 22.12. Das Repo `werkbank` muss im Ordner daneben liegen: Die Sprache zwischen App und Proxy gibt es nur einmal, dort.

```sh
git clone https://github.com/ittrail/werkbank.git
git clone https://github.com/ittrail/werkbank-proxy.git
cd werkbank-proxy
npm ci
npm run build
```

Das Ergebnis liegt in `paket/`: `sitebin-container-compose.yaml` und `app/` mit `start.cjs` und den Seiten. Die letzte Zeile des Baus sagt, wer hinein darf.
`npm run build -- --nach=<Ordner>` legt es woanders ab.

`npm run typecheck` und `npm test` brauchen auch die Pakete von `werkbank`. Dafür dort vorher einmal `npm ci` aufrufen.

Für Docker genügt `app/`. Die Compose-Datei ist für Sitebin, und die schreibt der Bau erst, wenn du einen eigenen Zugangscode hast
(siehe „Zugangscode“). Ohne ihn meldet er das und ist trotzdem fertig.

## Betreiben auf Sitebin

Leg deinen Zugangscode in eine Datei, setz `ZUGANGSCODE_DATEI` auf ihren Pfad und trag in `sitebin-container-compose.yaml` bei `HOSTNAMEN` deine Adresse
ein. Dort stehen auch die Grenzen des öffentlichen Proxys; für einen eigenen dürfen sie kleiner sein. Dann bauen, den Inhalt von `paket/` in eine Site auf
[Sitebin](https://github.com/ittrail/sitebin.io) hochladen und sie auf „Container“ stellen. Den Ordner `daten` legt Sitebin selbst an.

Beim Aktualisieren:

1. `daten/` sichern, dazu das laufende `app/` und die laufende Compose-Datei. Das ist der Rückweg.
2. Zuerst `app/` ersetzen, dann die Compose-Datei, falls sich hier etwas daran geändert hat. Sie muss dieselben `HOSTNAMEN` haben wie bisher, sonst kommt niemand mehr hinein.
3. Eine geänderte Compose-Datei startet das Projekt sofort neu, sonst „Restart“ drücken. Alle Werkbanken verbinden danach von selbst neu.
   Hat der Proxy eine vorher wegen ihres Zugangscodes abgewiesen, versucht sie es erst nach fünf bis acht Minuten wieder, oder gleich nach einem Neustart von Werkbank.
4. `/gesund` antwortet `{"ok":true}`. Im Protokoll steht „läuft auf Port 3000, … Geräte bekannt“, und die Zahl passt zu den Dateien in `daten/geraete`. Eine Zeile mit „Achtung“ darf
   dort nicht stehen.

`daten/` bleibt immer liegen. Ältere Fassungen des Proxys lesen die Dateien neuerer weiter.

## Betreiben mit Docker

```
docker build -t werkbank-proxy .
docker run -d --name werkbank-proxy --restart unless-stopped --read-only --cap-drop ALL --memory 512m \
  -p 127.0.0.1:3000:3000 -v werkbank-proxy:/data -e VERTRAUTER_PROXY=1 -e HOSTNAMEN=proxy.example.at \
  -e ZUGANGSCODE=<dein Code> werkbank-proxy
```

Davor gehört ein Webserver, der TLS macht und WebSockets durchreicht. In Caddy genügt `reverse_proxy 127.0.0.1:3000`.
Werkbank spricht mit einem Proxy nur über `https://`, außer auf dem eigenen PC. `GET /gesund` sagt, ob alles läuft.

## Einstellungen

Alle als Umgebungsvariablen, keine ist Pflicht. „Je IP“ heißt bei IPv6 überall je /48.

| Name | Vorgabe | |
|---|---|---|
| `PORT` | 3000 | |
| `DATEN_ORDNER` | `/data` | muss beschreibbar sein |
| `SEITEN_ORDNER` | `seiten` neben `start.cjs` | |
| `HOSTNAMEN` | leer | Namen, unter denen Werkbanken den Proxy kennen, mit Komma getrennt. Leer: Der Name aus der Anfrage gilt. Das reicht nur, wenn der Webserver davor fremde Namen abweist |
| `ZUGANGSCODE` | leer | Nur wer den Code kennt, darf den Proxy benutzen. 8 bis 64 Zeichen, mehrere mit Komma getrennt. Leer: offen für alle |
| `VERTRAUTER_PROXY` | 0 | wie viele eigene Webserver davorstehen. Erst dann zählt die Adresse aus `X-Forwarded-For` |
| `VERBINDUNGEN_GESAMT` | 4000 | gleichzeitig offene WebSockets. Ein Zehntel davon ist für die Anmeldung da |
| `VERBINDUNGEN_JE_IP` | 300 | |
| `ANMELDUNGEN_JE_MINUTE` | 60 | je IP |
| `LEITUNGEN_JE_GERAET` | 200 | gleichzeitig; je Gegenstelle braucht es zwei, mehr als 32 bekommt keine |
| `ANWAHLEN_JE_MINUTE` | 240 | je Gerät; je IP sind es höchstens 1000 |
| `EINLADUNGEN_JE_GERAET` | 20 | gleichzeitig offen |
| `VERSUCHE_JE_EINLADUNG` | 10 | danach ist sie weg |
| `DATEN_GB_JE_TAG` | 50 | je Gerät, beide Richtungen zusammen. Ein Neustart zählt von vorne |
| `DATEN_GB_JE_IP` | 100 | am Tag; sind beide Enden einer Leitung dort, zählt es zweimal. Ein Neustart zählt von vorne |
| `DATEN_GB_GESAMT` | 500 | am Tag, was der Proxy durchreicht. Übersteht einen Neustart |
| `TZ` | UTC | nach welcher Uhr ein Tag beginnt, etwa `Europe/Vienna` |
| `STATISTIK_KENNWORT` | leer | öffnet die Seite `/statistik`. Mindestens 12 Zeichen, kein Zugangscode. Leer: Die Seite gibt es nicht |
| `GERAETE_GESAMT` | 20000 | |
| `NEUE_GERAETE_JE_IP` | 50 | am Tag |
| `KENNUNGEN_GESAMT` | 500000 | auf den Listen aller Geräte zusammen, rund 110 Byte Speicher je Stück; eine unterschriebene Trennung zählt fünffach |
| `NEUE_KENNUNGEN_JE_IP` | 5000 | am Tag |
| `TEMPO_MB_JE_IP` | 25 | in der Sekunde, mindestens 1; sind beide Enden einer Leitung dort, zählt es einmal. Wer schneller ist, wird gebremst, nicht getrennt |
| `PUFFER_MB` | 96 | was über alle Leitungen zusammen höchstens auf langsame Empfänger wartet |

## Zugangscode

Mit `ZUGANGSCODE` nimmt der Proxy nur Werkbanken an, die einen der Codes kennen. Die App schickt nie den Code, sondern einen Beweis, der nur für diese
eine Anmeldung gilt. Eingetragen wird er in Werkbank unter „Verbindungen“, „Dieser PC“. Wer über einen eigenen Proxy einlädt, gibt ihn im Magic Link mit,
hinter dem `#`, also nie an den Server. Eingeladene müssen ihn nicht abtippen, können den Proxy danach aber auch für eigene Verbindungen benutzen.

- **Guten Code erzeugen:** `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`
- **Eigenen Code wechseln:** erst beide eintragen (`neu,alt`), überall den neuen speichern, dann den alten streichen. Wer den Code nicht mehr hat,
  bleibt ab der nächsten Anmeldung draußen; ein Neustart des Proxys meldet alle neu an.
- Zehn falsche Codes in einer Minute sperren die Adresse für den Rest der Minute. Geräte, die schon länger gekoppelt sind, zählen dabei jedes für sich.

### Zwei Codes am öffentlichen Proxy

Er lässt den **öffentlichen** Code herein und den **eigenen** des Betreibers. Der öffentliche ist in jeder Werkbank eingebaut (`PUBLIC_CODE` in
`../werkbank/src/remote/types.ts`), gehört nur zu diesem Proxy und ist kein Geheimnis. Er hat einen Zweck: Wird er gewechselt, kommen nur noch aktuelle Fassungen
hinein, die Geräte mit dem eigenen Code aber wie immer.

Was gilt, steht sichtbar in `sitebin-container-compose.yaml`, und `npm run build` setzt die Werte ein:

| Zeile | Wer hinein darf |
|---|---|
| `ZUGANGSCODE: "{öffentlicher Code}, {eigener Code}"` | alle mit Werkbank, dazu die Geräte des Betreibers |
| `ZUGANGSCODE: "{eigener Code}"` | nur, wer den eigenen hat |
| `ZUGANGSCODE: ""` | jeder, auch ohne Werkbank |

Der eigene kommt aus `~/.config/werkbank/proxy-zugangscode.txt` (anderer Ort: `ZUGANGSCODE_DATEI`) und steht nie im Repo. Fehlt die Datei, schreibt der Bau keine
Compose-Datei, statt still eine andere Regel auszuliefern.

**Den öffentlichen Code wechseln:**

1. In `werkbank` einen neuen `PUBLIC_CODE` eintragen, den alten Wert hier dazwischen schreiben: `"{öffentlicher Code}, <alter Wert>, {eigener Code}"`.
2. Proxy bauen und ausliefern. Der Bau meldet „der öffentliche, ein weiterer, der eigene“. Erst danach die neue Fassung von Werkbank, Dienst und Apps herausgeben,
   sonst kommen gerade die, die schon aktualisiert haben, nicht hinein.
3. Übergangszeit abwarten, etwa vier Wochen. Apps aus den Stores kommen später an als ein Update am PC.
4. Den alten Wert streichen, bauen, ausliefern. Wer noch die alte Fassung hat, liest: „Diese Fassung von Werkbank kommt nicht mehr über …“.

Bei Missbrauch entfällt Schritt 3. Dann bleiben alte Fassungen sofort draußen.

## Offen für alle

Den öffentlichen Code hat jeder, der Werkbank herunterlädt. Was er belegen darf, begrenzen deshalb Zahlen, und zwar je Adresse und zusammen.

**Wie viele Verbindungen braucht wer?** Jedes Gerät hält eine zum Proxy. Je Gegenstelle und Richtung kommt eine Leitung dazu, mit einer Verbindung an jedem Ende.
Zwei PCs, die einander sehen, brauchen je zwei. Ein Handy braucht eine je PC, der PC dafür auch eine.

| Hinter einer Adresse | Rechnung | Verbindungen |
|---|---|---|
| ein PC, ein Handy, ein PC anderswo | 2 + 2 × 1 + 2 | 6 |
| fünf PCs, alle miteinander, fünf Handys mit je einem PC | 10 + 10 Paare × 4 + 5 × 2 | 60 |
| zehn PCs, alle miteinander, zehn Handys mit je zwei PCs | 20 + 45 Paare × 4 + 20 × 2 | 240 |

- **600 Verbindungen je Adresse** sind mehr als doppelt so viel, wie das große Büro braucht. Warum, steht unten bei „Geteilte Adressen“.
- **1500 zusammen** sind, was bei einem gezielten Angriff sicher in 512 MB passt. 150 davon sind für die Anmeldung da. Wer sich nicht anmeldet, belegt also keinem
  anderen den Platz, und ist auch dort alles voll, weicht der Langsamste.
- Ist alles belegt, gibt die Adresse mit den meisten Verbindungen eine ab. Neuen Geräten gehört dabei ein Fünftel, der Rest denen, die schon länger gekoppelt sind.
- **500 GB am Tag** sind im Schnitt 46 MBit/s in jede Richtung, rund ein Zwanzigstel einer Leitung mit 1 GBit/s. **100 GB je Adresse** sind im großen Büro 5 GB für jedes Gerät.
  Terminals und Projekte brauchen wenig, ins Gewicht fallen nur Dateien und Aufnahmen.
- Je mehr vom Tag schon verbraucht ist, desto weniger bekommt eine neue Adresse: ein Drittel dessen, was bis 400 GB noch übrig ist. Die letzten 100 GB bleiben Geräten,
  die schon seit gestern oder länger gekoppelt sind.
- Was ein Gerät dem Proxy selbst sagt, zählt eigens: 4 MB in der Minute je Adresse, damit niemand ihn mit langen Listen beschäftigt.
- **10 MB in der Sekunde je Adresse**, das sind 80 MBit/s. Sitebin gibt einem Container in der Vorgabe einen halben Prozessorkern. Damit schafft der Proxy zusammen rund 50 MB, wenn große
  Stücke kommen, und rund 16 MB bei hunderten Leitungen mit vielen kleinen. Wird er langsam, hilft als Erstes ein ganzer Kern. Die Vorgabe ohne Compose-Datei ist 25.
  - Ohne diese Grenze ließe eine einzige Adresse mit hunderten vollen Leitungen alle anderen auf jedes Zeichen warten.
  - Gebremst wird, wer gerade am meisten schickt. Wer hinter derselben Adresse nur tippt, merkt nichts davon.
- **Speicher:** Liest ein Empfänger nicht, staut es sich, und zwar auch in den Puffern des Betriebssystems. Von selbst nimmt Linux bis zu 10 MB je Leitung, und der Container zählt sie mit.
  Der Proxy begrenzt sie auf ein Vierzigstel davon. Außerdem liest er zehnmal in der Sekunde den Verbrauch des Containers:
  - Ab 60 % kappt er gestaute Leitungen, zuerst die der Adresse mit den meisten, und wartet dann, ob es wirkt. Werkbank verbindet von selbst neu, und Getipptes, das nicht bestätigt war,
    schickt sie noch einmal.
  - Staut es sich nicht, liegt es wohl nicht an den Leitungen. Erst wenn länger als fünf Sekunden über 80 % belegt sind, trennt er einige Verbindungen der größten Adresse.
    Hilft auch das dreimal nicht, hört er damit auf und schreibt es ins Protokoll.
  - Lassen sich die Puffer nicht begrenzen oder der Verbrauch nicht lesen, steht beim Start „Achtung“ im Protokoll. Ohne begrenzte Puffer dürfen sich höchstens 32 Leitungen zugleich stauen.
- 1350 ruhige Verbindungen brauchen 35 MB. In einem Container mit weniger als 512 MB gehört `VERBINDUNGEN_GESAMT` trotzdem im selben Verhältnis kleiner.
- Ist die Ablage voll, vergisst der Proxy zuerst Geräte, die weg und mit niemandem gekoppelt sind. Ihre Listen melden Geräte beim nächsten Verbinden ohnehin neu.

**Geteilte Adressen:** Im Mobilfunk stehen oft Hunderte fremde Handys hinter einer IPv4-Adresse, und bei IPv6 liegen viele Anschlüsse eines Anbieters in einem /48.
Darum gilt am öffentlichen Proxy:

- 600 Verbindungen, 300 Anmeldungen in der Minute und 200 neue Geräte am Tag je Adresse statt 300, 60 und 50. Eine Anmeldung kostet gut zwei Millisekunden Rechenzeit.
- Schickt ein bekanntes Gerät einen alten Code, ist das kein Rateversuch und sperrt niemanden sonst aus. Umgekehrt kommt es auch hinein, während an seiner Adresse
  jemand Codes durchprobiert.
- Bewusst so bleibt: Neue Geräte warten neben so jemandem bis zur nächsten Minute, und die 100 GB am Tag gelten für alle hinter der Adresse zusammen.

Ob eine Grenze zu eng ist, zeigt die Statistik: Dort steht je Grund, wie oft der Proxy abgewiesen hat. Steigen „Zu viele Anmeldungen“, „Zu viele neue Geräte“ oder
„Tagesmenge einer Adresse erreicht“, ohne dass jemand angreift, gehört die Zahl dazu hinaufgesetzt.

**Was man an der Grenze liest:** Der Proxy schließt mit 4004 oder lehnt mit 429 oder 503 ab. In Werkbank steht dann „… ist überlastet oder hat eine Grenze erreicht.
Werkbank versucht es von selbst weiter.“, beim Koppeln „Der Proxy nimmt gerade nichts mehr an“.

**Was das nicht kann:** Gegen sehr viele Adressen zugleich hilft es nur eine Weile. Dann hilft ein neuer öffentlicher Code, und die eigenen Geräte bleiben drin.

## Statistik

`/statistik` zeigt, wie viel heute, gestern, in den letzten 30 Tagen und je Monat über den Proxy ging, wie viel von der Tagesgrenze verbraucht ist und warum er
jemanden abgewiesen hat. Der Browser fragt nach einem Kennwort, der Name dazu ist egal. Zehn falsche Kennwörter in einer Minute sperren die Adresse für den Rest der Minute.
Die Seite antwortet nur über https, der Webserver davor muss also `X-Forwarded-Proto` setzen. Caddy macht das von selbst.

`npm run build` nimmt das Kennwort aus `~/.config/werkbank/proxy-statistik.txt` (anderer Ort: `STATISTIK_DATEI`). Fehlt die Datei, gibt es die Seite nicht, und der Bau sagt es.
Codes und Kennwort dürfen kein `$` enthalten, denn Docker Compose hielte es für eine Variable. Untaugliche lehnt schon der Bau ab.

## Was gespeichert wird

Je Gerät eine Datei `daten/geraete/<Kennung>.json`: welche Kennungen es durchlässt, seine offenen Einladungen (Nummer, Ablauf, Versuche),
Trennungen, die der andere noch nicht weiß, samt der Unterschrift dazu, und die Tage, an denen es zum ersten und zum letzten Mal da war. Keine Namen, keine Inhalte, keine IP-Adressen.
Dazu `daten/tage.json`: je Tag die durchgereichte Menge, die meisten Geräte und Leitungen zugleich und wie oft der Proxy warum abgewiesen hat. Nur Summen, 400 Tage lang.
Was 180 Tage niemand benutzt, wird gelöscht. Geht der Ordner verloren, melden die Werkbanken ihre Listen beim nächsten Verbinden neu;
verloren sind dann nur offene Einladungen und nicht zugestellte Trennungen.

## Was der Proxy sieht

- **Er sieht:** welche Kennungen wann von welcher IP-Adresse aus da sind, wer mit wem verbunden ist und wie viel dabei fließt.
- **Er sieht nicht:** Namen, Projekte, Terminals, Dateien. Zwischen den Werkbanken läuft TLS 1.3, und jede prüft den Schlüssel der anderen selbst.
- **Er kann:** Verbindungen verweigern, verzögern, kappen und behaupten, jemand habe getrennt. Ohne dessen Unterschrift ändert das an der Kopplung nichts.
- **Er kann nicht:** sich als Gegenstelle ausgeben, etwas unbemerkt verändern oder eine Kopplung aufheben.

Im Protokoll stehen von Kennungen höchstens die ersten vier Zeichen.

## Die Repos

| Repo | Inhalt |
|---|---|
| [werkbank](https://github.com/ittrail/werkbank) | Das Programm mit Fenster, sein Kern und die Sprache, die Proxy und Geräte miteinander sprechen |
| [werkbank-headless](https://github.com/ittrail/werkbank-headless) | Der Dienst ohne Fenster für Windows, macOS und Linux |
| **werkbank-proxy** (dieses) | Der Vermittler, über den die Geräte einander finden |
| [werkbank-client-kern](https://github.com/ittrail/werkbank-client-kern) | Der gemeinsame Rust-Kern der beiden Apps |
| [werkbank-ios](https://github.com/ittrail/werkbank-ios) | Die App für iPhone und iPad |
| [werkbank-android](https://github.com/ittrail/werkbank-android) | Die App für Android |

Werkbank ist ein unabhängiges Projekt. Es gehört nicht zu Anthropic und wird von Anthropic nicht unterstützt.

## Lizenz

[MIT](LICENSE). Eingebaut ist außerdem `ws`: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
