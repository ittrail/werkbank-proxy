# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub: open the
[Security tab](https://github.com/ittrail/werkbank-proxy/security) of this repository and choose
**Report a vulnerability**. Only the maintainers see the report. Please do not open a public
issue for anything you believe can be exploited.

If you have no GitHub account, write to [office@ittrail.at](mailto:office@ittrail.at) instead.

A useful report says:

- the version you tested, or the commit when you built from source, and the operating system;
- how the proxy runs: Docker, Sitebin or plain Node.js, and what stands in front of it;
- the settings it runs with, without the values of `ZUGANGSCODE` and `STATISTIK_KENNWORT`;
- what you did, what happened and what you expected.

Leave invitation links, access codes, keys and other people's data out of the report. You can
write in English or German.

## Which versions get fixes

The newest release. A fix ships as a new release, older ones get none. If you wish, the release
notes name you.

## What belongs here

The proxy itself, its pages and the Docker image that the `Dockerfile` builds. The devices and their
encryption are in [werkbank](https://github.com/ittrail/werkbank) and
[werkbank-client-kern](https://github.com/ittrail/werkbank-client-kern).

If you test, please run a proxy of your own. Do not test load or limits against the public proxy
`werkbank-proxy.ittrail.cloud`, other people depend on it.

## Intended, not a finding

- **The built-in access code of the public proxy.** `PUBLIC_CODE` in the `werkbank` repository is in every
  copy of Werkbank on purpose. It belongs to the public proxy run by IT-Trail GmbH and is not a
  secret. It lets a device in and decrypts nothing. It only allows the operator to lock out old
  versions later by changing the code.
- **What the proxy sees.** It knows which device IDs are online from which IP address, who is
  connected to whom, when, and how much is transferred. It can refuse, delay or cut connections.
  Reading or changing content, posing as a device or undoing a pairing would be a finding.
- **The public proxy is open to everyone.** Limits for each address and for all together keep single users
  from taking all of it. They do not stop an attack from very many addresses. A way for few addresses to
  shut others out is a finding.
- **Without `ZUGANGSCODE`** a proxy of your own is open to everyone who knows its address. The README says so.
