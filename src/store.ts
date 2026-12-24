/** Ablage auf der Platte: je Gerät eine kleine Datei. Keine Namen, keine Inhalte, keine IP-Adressen. */
import fs from 'node:fs';
import path from 'node:path';
import { isDeviceId } from '@werkbank/remote/identity';
import { MAX_ALLOW, isInviteId, isProof } from '@werkbank/remote/protocol';

export const DAY = 86_400_000;
/** Ein Beweis belegt rund viermal so viel wie eine Kennung */
export const PROOF = 4;
const KEEP_DAYS = 180, today = (): number => Math.floor(Date.now() / DAY);

/** Entweder steht danach das Neue da oder noch das Alte, nie etwas Halbes. */
export async function writeSafe(file: string, text: string): Promise<void> {
  const f = await fs.promises.open(file + '.tmp', 'w', 0o600);
  try {
    await f.writeFile(text);
    await f.sync(); // sonst kann nach einem Stromausfall der neue Name auf eine leere Datei zeigen
  } finally { await f.close(); }
  // Unter Windows hält der Virenscanner die Datei manchmal kurz fest
  for (let n = 0; ; n++) try { return await fs.promises.rename(file + '.tmp', file); } catch (e) { if (n > 5) throw e; await new Promise((r) => setTimeout(r, 40 * (n + 1))); }
}

export interface Invite { until: number; tries: number }
export interface Rec {
  id: string;
  /** Wen dieses Gerät durchlässt */
  allow: Set<string>;
  /** Wen es getrennt hat, ohne dass der andere es schon weiß: der Tag und der Beweis, wie das Gerät ihn mitgegeben hat. Ihn zu prüfen ist Sache des anderen. */
  gone: Map<string, { day: number; proof?: string }>;
  invites: Map<string, Invite>;
  /** Tag seit 1970. Genauer muss es niemand wissen. */
  seen: number;
  /** Tag, an dem es zum ersten Mal da war */
  since: number;
}

export class Store {
  readonly recs = new Map<string, Rec>();
  /** false, solange sich etwas nicht schreiben lässt */
  healthy = true;
  private owners = new Map<string, string>();
  private dirty = new Set<Rec>();
  /** Wer wissen will, wann sein Stand auf der Platte liegt */
  private waiting = new Map<Rec, { done: Promise<void>; tell(): void }>();
  private running: Promise<void> | undefined;
  private retry: NodeJS.Timeout | undefined;
  private dir: string;

  constructor(data: string, private log: (line: string) => void) {
    this.dir = path.join(data, 'geraete');
    fs.mkdirSync(this.dir, { recursive: true });
    let broken = 0;
    for (const name of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, name), id = name.replace(/\.json$/, '');
      try {
        if (name.endsWith('.tmp') || (name.endsWith('.defekt') && fs.statSync(file).mtimeMs < Date.now() - KEEP_DAYS * DAY)) fs.rmSync(file);
        else if (name.endsWith('.json') && isDeviceId(id)) { const rec = readRec(id, fs.readFileSync(file, 'utf8')); this.recs.set(id, rec); for (const i of rec.invites.keys()) this.owners.set(i, id); }
      } catch {
        // Eine kaputte Datei kostet ein Gerät seine Liste, die es bei der nächsten Anmeldung neu schickt. Alle anderen merken nichts.
        broken++;
        try { fs.renameSync(file, file + '.defekt'); } catch { /* dann eben nicht */ }
      }
    }
    if (broken) log(`${broken} beschädigte Gerätedateien beiseitegelegt`);
  }

  get(id: string): Rec | undefined { return this.recs.get(id); }
  /** Alle gemerkten Kennungen zusammen: Sie machen fast den ganzen Speicher aus. */
  get ids(): number { let n = 0; for (const r of this.recs.values()) n += sizeOf(r); return n; }
  /** Neues Gerät; auf die Platte kommt es erst, wenn es etwas zu merken gibt. */
  add(id: string): Rec { const rec: Rec = { id, allow: new Set(), gone: new Map(), invites: new Map(), seen: today(), since: today() }; this.recs.set(id, rec); return rec; }

  mutual(a: string, b: string): boolean { return !!this.recs.get(a)?.allow.has(b) && !!this.recs.get(b)?.allow.has(a); }
  private paired(r: Rec): boolean { for (const id of r.allow) if (this.recs.get(id)?.allow.has(r.id)) return true; return false; }
  /** Seit gestern oder länger hier und mit jemandem gekoppelt, der es auch will. Wird es eng, kommen diese Geräte zuletzt dran. */
  known(id: string): boolean { const r = this.recs.get(id); return !!r && r.since < today() && this.paired(r); }
  /**
   * Schafft Platz, wenn die Ablage voll ist: Sonst genügten ein paar Adressen mit Geduld, und nie wieder käme jemand Neues hinein. Gehen muss, wer nicht da ist, zuerst wer mit niemandem gekoppelt ist,
   * dann wer die meisten Kennungen hat oder am längsten weg war. Er verliert wenig: Seine Liste meldet jedes Gerät beim nächsten Verbinden neu, nur offene Einladungen und nicht zugestellte Trennungen sind weg.
   */
  evict(online: (id: string) => boolean, what: 'devices' | 'ids', need: number): void {
    const by = what === 'ids' ? (a: Rec, b: Rec) => sizeOf(b) - sizeOf(a) : (a: Rec, b: Rec) => a.seen - b.seen;
    const away = [...this.recs.values()].filter((r) => !online(r.id)).map((r) => ({ r, paired: this.paired(r) })).sort((a, b) => Number(a.paired) - Number(b.paired) || by(a.r, b.r));
    let n = 0;
    for (const { r } of away) { if (n >= need) break; n += what === 'ids' ? sizeOf(r) : 1; this.clear(r); this.recs.delete(r.id); }
    if (n) this.log(`Ablage voll: ${what === 'ids' ? `${n} Kennungen` : `${n} Geräte`} vergessen, die gerade nicht da waren`);
  }
  private clear(rec: Rec): void { rec.allow.clear(); rec.gone.clear(); for (const no of rec.invites.keys()) this.owners.delete(no); rec.invites.clear(); void this.save(rec); }

  invite(no: string): { owner: Rec; invite: Invite } | undefined {
    const owner = this.recs.get(this.owners.get(no) ?? ''), invite = owner?.invites.get(no);
    if (!owner || !invite) return undefined;
    if (invite.until > Date.now()) return { owner, invite };
    void this.dropInvite(owner, no);
    return undefined;
  }
  putInvite(rec: Rec, no: string, until: number): Promise<void> {
    rec.invites.set(no, { until, tries: rec.invites.get(no)?.tries ?? 0 }); this.owners.set(no, rec.id);
    return this.save(rec);
  }
  dropInvite(rec: Rec, no: string): Promise<void> {
    if (!rec.invites.delete(no)) return Promise.resolve();
    this.owners.delete(no);
    return this.save(rec);
  }

  /** Erfüllt, sobald der Stand dieses Geräts auf der Platte liegt. Nicht erst, wenn alles geschrieben ist: Ein paar Geräte, die dauernd etwas ändern, hielten sonst alle auf. */
  save(rec: Rec): Promise<void> {
    this.dirty.add(rec);
    let w = this.waiting.get(rec);
    if (!w) { let tell = (): void => {}; const done = new Promise<void>((r) => { tell = r; }); this.waiting.set(rec, w = { done, tell }); }
    this.kick();
    return w.done;
  }
  private kick(): void {
    // Ohne Arbeit wäre run() schon fertig, bevor es hier in running steht, und bliebe dort für immer
    if (!this.running && this.dirty.size) this.running = this.run();
  }
  private async run(): Promise<void> {
    const failed = new Set<Rec>();
    try {
      for (const rec of this.dirty) {
        const w = this.waiting.get(rec);
        this.dirty.delete(rec); this.waiting.delete(rec);
        try { await this.write(rec); failed.delete(rec); } catch { failed.add(rec); }
        w?.tell();
      }
    } finally { this.running = undefined; }
    if (this.healthy !== !failed.size) this.log(failed.size ? 'Datenordner lässt sich nicht beschreiben, neuer Versuch alle 30 s' : 'Datenordner geht wieder');
    this.healthy = !failed.size;
    for (const rec of failed) this.dirty.add(rec);
    if (failed.size) { clearTimeout(this.retry); this.retry = setTimeout(() => this.kick(), 30_000); this.retry.unref(); }
  }

  private async write(rec: Rec): Promise<void> {
    const file = path.join(this.dir, rec.id + '.json');
    if (isEmpty(rec)) return fs.promises.rm(file, { force: true });
    await writeSafe(file, JSON.stringify({ v: 1, erlaubt: [...rec.allow], getrennt: Object.fromEntries([...rec.gone].map(([id, g]) => [id, g.day])), beweise: Object.fromEntries([...rec.gone].flatMap(([id, g]) => (g.proof ? [[id, g.proof]] : []))), einladungen: Object.fromEntries([...rec.invites].map(([no, i]) => [no, { bis: i.until, versuche: i.tries }])), seit: rec.since, gesehen: rec.seen }));
  }

  /** Abgelaufenes und seit 180 Tagen Unbenutztes entfernen; online = gerade angemeldet. */
  sweep(online: (id: string) => boolean): void {
    const now = today(), old = now - KEEP_DAYS;
    for (const rec of this.recs.values()) {
      const here = online(rec.id), size = rec.gone.size + rec.invites.size;
      for (const [id, g] of rec.gone) if (g.day < old) rec.gone.delete(id);
      for (const [no, i] of rec.invites) if (i.until <= Date.now()) { rec.invites.delete(no); this.owners.delete(no); }
      if (!here && rec.seen < old) this.clear(rec);
      else if ((here && rec.seen !== now) || rec.gone.size + rec.invites.size !== size) { if (here) rec.seen = now; void this.save(rec); }
      if (!here) this.forget(rec);
    }
  }
  /** Ein leerer Eintrag eines abgemeldeten Geräts braucht keinen Platz. */
  forget(rec: Rec): void { if (isEmpty(rec)) this.recs.delete(rec.id); }
  seenToday(rec: Rec): void { if (rec.seen !== today()) { rec.seen = today(); void this.save(rec); } }
  noteGone(rec: Rec, id: string, proof?: string): void {
    rec.gone.set(id, { day: today(), proof });
    if (rec.gone.size > MAX_ALLOW) rec.gone.delete(rec.gone.keys().next().value!);
  }

  async close(): Promise<void> { clearTimeout(this.retry); await this.running; if (this.dirty.size) await this.run(); clearTimeout(this.retry); }
}

/** Ein Beweis belegt so viel wie PROOF Kennungen */
const sizeOf = (r: Rec): number => { let n = r.allow.size + r.gone.size; for (const g of r.gone.values()) if (g.proof) n += PROOF; return n; };
export const isEmpty = (r: Rec): boolean => !r.allow.size && !r.gone.size && !r.invites.size;
function readRec(id: string, text: string): Rec {
  const j = JSON.parse(text), obj = (v: unknown): [string, any][] => (v && typeof v === 'object' ? Object.entries(v) : []), proofs = new Map(obj(j?.beweise).filter(([, p]) => isProof(p)));
  if (j?.v !== 1 || !Array.isArray(j.erlaubt)) throw new Error('unlesbar');
  return {
    id, allow: new Set(j.erlaubt.filter(isDeviceId).slice(0, MAX_ALLOW)), seen: Number.isSafeInteger(j.gesehen) ? j.gesehen : today(), since: Number.isSafeInteger(j.seit) ? j.seit : 0,
    gone: new Map(obj(j.getrennt).filter(([k, d]) => isDeviceId(k) && Number.isSafeInteger(d)).map(([k, day]) => [k, { day, proof: proofs.get(k) }])),
    invites: new Map(obj(j.einladungen).filter(([k, i]) => isInviteId(k) && Number.isSafeInteger(i?.bis)).map(([k, i]) => [k, { until: i.bis, tries: Number(i.versuche) || 0 }])),
  };
}
