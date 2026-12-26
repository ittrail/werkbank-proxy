# Werkbank proxy

The proxy through which the devices of [Werkbank](https://github.com/ittrail/werkbank) find each other: PCs,
computers without a screen and phones. It checks who a device is, tells it who is online and joins the
connections. Everything it passes on is encrypted from device to device, and it cannot read it.
One file, one library (`ws`), no database.

**Website:** <https://werkbank.ittrail.at> · **Deutsch:** [README.de.md](README.de.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Do you need your own?

The default in Werkbank is the public proxy run by IT-Trail GmbH (`werkbank-proxy.ittrail.cloud`). It
stays online until further notice but can go offline at any time. There is no service guarantee. If you
want to be independent, run your own with this repository.

## Building

You need Node.js 22.12 or newer. The `werkbank` repository has to be next to this one: the language between
app and proxy exists only once, there.

```sh
git clone https://github.com/ittrail/werkbank.git
git clone https://github.com/ittrail/werkbank-proxy.git
cd werkbank-proxy
npm ci
npm run build
```

The result is in `paket/app`: `start.cjs` and the pages. That is all Docker needs.
`npm run build -- --nach=<folder>` puts it somewhere else.

`npm run typecheck` and `npm test` also need the packages of `werkbank`, so run `npm ci` there first.

The build also writes a compose file for Sitebin, but only if you have an access code of your own (see
[Access code](#access-code)). Without one it says so and is finished all the same.

## Running with Docker

```sh
docker build -t werkbank-proxy .
docker run -d --name werkbank-proxy --restart unless-stopped --read-only --cap-drop ALL --memory 512m \
  -p 127.0.0.1:3000:3000 -v werkbank-proxy:/data -e VERTRAUTER_PROXY=1 -e HOSTNAMEN=proxy.example.com \
  -e ZUGANGSCODE=<your code> werkbank-proxy
```

Put a web server in front of it that does TLS and passes on WebSockets. In Caddy,
`reverse_proxy 127.0.0.1:3000` is enough. Werkbank only talks to a proxy over `https://`, except on your
own PC. `GET /gesund` says whether everything is running.

Then enter the address in Werkbank under "Connections", "This PC", or with
`werkbank config proxy https://proxy.example.com` in the service without a window. The apps get it with the
invitation link.

## Running on Sitebin

1. Put your access code into a file and set `ZUGANGSCODE_DATEI` to its path.
2. Enter your address at `HOSTNAMEN` in `sitebin-container-compose.yaml`. The file also has the limits of the
   public proxy. For your own they can be lower.
3. Run `npm run build`, upload the content of `paket/` to a site on
   [Sitebin](https://github.com/ittrail/sitebin.io) and switch the site to "Container". Sitebin creates the folder
   `daten` itself.

To update:

1. Back up `daten/`, and with it the running `app/` and the running compose file. That is your way back.
2. Replace `app/` first, then the compose file if anything in it has changed here. It must have the same `HOSTNAMEN` as
   before, otherwise nobody gets in any more.
3. A changed compose file restarts the project at once; otherwise press "Restart". Every Werkbank reconnects by itself.
   If the proxy had turned one away because of its access code, it only tries again after five to eight minutes, or as soon as
   Werkbank is restarted.
4. `/gesund` answers `{"ok":true}`. The log is in German. It says "läuft auf Port 3000, … Geräte bekannt", and the number
   matches the files in `daten/geraete`. There must be no line with "Achtung" (warning).

`daten/` always stays. Older versions of the proxy can still read the files of newer ones.

## Settings

All of them are environment variables, and none is required. For IPv6, "per IP" always means per /48.

| Name | Default | |
|---|---|---|
| `PORT` | 3000 | |
| `DATEN_ORDNER` | `/data` | the data folder, has to be writable |
| `SEITEN_ORDNER` | `seiten` next to `start.cjs` | the pages |
| `HOSTNAMEN` | empty | the names under which the devices know the proxy, separated by commas. Empty: the name in the request counts. That is only enough if the web server in front turns away other names |
| `ZUGANGSCODE` | empty | access code: only devices that know it may use the proxy. 8 to 64 characters, several separated by commas. Empty: open to everyone |
| `VERTRAUTER_PROXY` | 0 | how many web servers of your own stand in front. Only then does the address in `X-Forwarded-For` count |
| `VERBINDUNGEN_GESAMT` | 4000 | WebSockets open at the same time. A tenth of them is for signing in |
| `VERBINDUNGEN_JE_IP` | 300 | the same, per IP |
| `ANMELDUNGEN_JE_MINUTE` | 60 | sign-ins per minute and IP |
| `LEITUNGEN_JE_GERAET` | 200 | connections of one device at the same time. It needs two for each other device, and none gets more than 32 |
| `ANWAHLEN_JE_MINUTE` | 240 | new connections per minute and device; at most 1000 per IP |
| `EINLADUNGEN_JE_GERAET` | 20 | open invitations per device |
| `VERSUCHE_JE_EINLADUNG` | 10 | attempts per invitation, after that it is gone |
| `DATEN_GB_JE_TAG` | 50 | GB per device and day, both directions together. A restart starts from zero |
| `DATEN_GB_JE_IP` | 100 | GB per IP and day. If both ends are there, it counts twice. A restart starts from zero |
| `DATEN_GB_GESAMT` | 500 | GB per day that the proxy passes on. Survives a restart |
| `TZ` | UTC | the clock by which a day begins, for example `Europe/Vienna` |
| `STATISTIK_KENNWORT` | empty | opens the page `/statistik`. At least 12 characters and not an access code. Empty: there is no such page |
| `GERAETE_GESAMT` | 20000 | devices the proxy remembers |
| `NEUE_GERAETE_JE_IP` | 50 | new devices per IP and day |
| `KENNUNGEN_GESAMT` | 500000 | device IDs on the lists of all devices together, about 110 bytes of memory each. A signed disconnection counts five times |
| `NEUE_KENNUNGEN_JE_IP` | 5000 | new ones per IP and day |
| `TEMPO_MB_JE_IP` | 25 | MB per second and IP, at least 1. If both ends of a connection are there, it counts once. Whoever is faster is slowed down, not disconnected |
| `PUFFER_MB` | 96 | how much may wait for slow receivers, over all connections |

## Access code

With `ZUGANGSCODE` the proxy only accepts devices that know one of the codes. They never send the code, only a
proof that is valid for this one sign-in. You enter it in Werkbank under "Connections", "This PC". Whoever invites
someone through a proxy of their own sends it along in the invitation link, behind the `#`, so it never goes to the server.
The people you invite do not have to type it, but afterwards they can use the proxy for connections of their own too.

- **Making a good code:** `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"`
- **Changing your code:** first enter both (`new,old`), save the new one everywhere, then remove the old one.
  Whoever does not have the new one stays out from the next sign-in on. A restart of the proxy signs everyone in again.
- Ten wrong codes in a minute lock the address for the rest of that minute. Devices that have been paired for longer
  are counted one by one.
- Codes and the password must not contain `$`, because Docker Compose would take it for a variable. The build already
  refuses such codes.

**The public proxy has two.** It accepts the public code and the one of its operator. The public one is built into every
Werkbank (`PUBLIC_CODE` in `src/remote/types.ts` of the `werkbank` repository), belongs only to this proxy and is not a
secret. It has one purpose: when it is changed, only up-to-date versions get in.
[README.de.md](README.de.md) describes how the operator changes it, and how the limits of the public proxy were worked out.

## Memory and speed

- If a receiver does not read, data piles up, in the buffers of the operating system too. Linux allows up to 10 MB for each
  connection, and the container counts it. The proxy limits these buffers to a fortieth of that.
- It also reads the memory use of the container ten times a second. From 60 % on it cuts connections that are blocked,
  first those of the address with the most of them, and then waits to see whether that helps. Werkbank reconnects by itself and
  sends again what was typed and not confirmed.
- Only when more than 80 % is in use for longer than five seconds without anything piling up does it disconnect some
  connections of the largest address. If that does not help three times, it stops and writes so into the log.
- With half a processor core, the default for a container on Sitebin, the proxy passes on about 50 MB per second in large
  pieces and about 16 MB with hundreds of connections and many small ones. If it gets slow, a whole core is the first thing
  that helps.
- 1350 quiet connections need 35 MB. In a container with less than 512 MB, reduce `VERBINDUNGEN_GESAMT` in proportion.

## Statistics

`/statistik` shows how much went through the proxy today, yesterday, in the last 30 days and per month, how much of the daily limit
is used, and why devices were turned away. The browser asks for the password from `STATISTIK_KENNWORT`; the user name does not matter.
The page only answers over https, so the web server in front has to set `X-Forwarded-Proto`. Caddy does that by itself.

## What is stored

- One file per device, `geraete/<ID>.json`: which IDs it lets through, its open invitations (number, expiry, attempts), disconnections
  the other side does not know about yet with their signature, and the days on which it was first and last there. No names, no content, no
  IP addresses.
- `tage.json`: for each day the amount passed on, the most devices and connections at one time and how often the proxy turned
  devices away for which reason. Only totals, for 400 days.
- What nobody has used for 180 days is deleted. If the folder is lost, the devices report their lists again when they next connect.
  Only open invitations and disconnections that were not delivered are lost.
- The log contains at most the first four characters of an ID.

## What the proxy sees

- **It sees** which IDs are online when and from which IP address, who is connected to whom and how much is transferred.
- **It does not see** names, projects, terminals or files. The devices use TLS 1.3 between them, and each one checks the key of the other
  itself.
- **It can** refuse, delay and cut connections and claim that someone disconnected. Without that device's signature this
  does not change the pairing.
- **It cannot** pose as another device, change anything unnoticed or undo a pairing.

## The repositories

| Repository | What it is |
|---|---|
| [werkbank](https://github.com/ittrail/werkbank) | The program with a window, its core and the language that proxy and devices speak |
| [werkbank-headless](https://github.com/ittrail/werkbank-headless) | The service without a window for Windows, macOS and Linux |
| **werkbank-proxy** (this one) | The relay through which the devices find each other |
| [werkbank-client-kern](https://github.com/ittrail/werkbank-client-kern) | The shared Rust core of the two apps |
| [werkbank-ios](https://github.com/ittrail/werkbank-ios) | The app for iPhone and iPad |
| [werkbank-android](https://github.com/ittrail/werkbank-android) | The app for Android |

Werkbank is an independent project. It is not affiliated with or endorsed by Anthropic. Comments in the code are in German.

## Licence

[MIT](LICENSE). `ws` is built in as well: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
