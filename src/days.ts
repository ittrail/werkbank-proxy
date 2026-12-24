/** Was je Tag über den Proxy ging. Nur Summen, keine Kennungen und keine Adressen. Die Tagesgrenze benutzt dieselben Zahlen, darum fängt sie nach einem Neustart nicht von vorne an. */
import fs from 'node:fs';
import path from 'node:path';
import { writeSafe } from './store';

export interface Day { /** 2026-12-24, nach der Uhr des Proxys (TZ) */ date: string; bytes: number; /** die meisten zugleich */ devices: number; lines: number; /** Grund → Zahl */ refused: Record<string, number> }
/** Gut ein Jahr */
const KEEP = 400;
const count = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : 0);
const dateOf = (d: Date): string => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

export class Days {
  /** Die älteste zuerst, heute zuletzt */
  readonly all: Day[] = [];
  private file: string;
  private starts = 0;
  private ends = 0;
  private saved = '';
  private failing = false;
  private running: Promise<void> = Promise.resolve();

  constructor(data: string, private log: (line: string) => void) {
    this.file = path.join(data, 'tage.json');
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { return; /* der erste Tag */ }
    try {
      for (const [date, d] of Object.entries<any>(JSON.parse(text).tage)) if (/^\d{4}-\d\d-\d\d$/.test(date)) {
        this.all.push({ date, bytes: count(d?.byte), devices: count(d?.geraete), lines: count(d?.leitungen), refused: Object.fromEntries(Object.entries(d?.abgewiesen ?? {}).slice(0, 50).map(([why, n]) => [why, count(n)])) });
      }
      this.all.sort((a, b) => (a.date < b.date ? -1 : 1));
    } catch { log('Die Tageszahlen sind beschädigt und beginnen neu'); try { fs.renameSync(this.file, this.file + '.defekt'); } catch { /* dann wird sie überschrieben */ } }
  }

  get today(): Day {
    const now = Date.now();
    if (now >= this.ends || now < this.starts) this.turn();
    return this.all.at(-1)!;
  }
  private turn(): void {
    const now = new Date(), date = dateOf(now);
    [this.starts, this.ends] = [0, 1].map((n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n).getTime());
    // Ging die Uhr einmal vor, stünde hier ein Tag, der erst kommt, und bis dahin finge keine Tagesgrenze neu an
    while (this.all.length && this.all.at(-1)!.date > date) this.all.pop();
    if (this.all.at(-1)?.date !== date) this.all.push({ date, bytes: 0, devices: 0, lines: 0, refused: {} });
    this.all.splice(0, this.all.length - KEEP);
  }
  peak(devices: number, lines: number): void { const d = this.today; d.devices = Math.max(d.devices, devices); d.lines = Math.max(d.lines, lines); }
  refuse(why: string, n = 1): void { const r = this.today.refused; r[why] = (r[why] ?? 0) + n; }

  /** Schreibt, wenn sich etwas geändert hat */
  save(): Promise<void> {
    return this.running = this.running.then(async () => {
      const text = JSON.stringify({ v: 1, tage: Object.fromEntries(this.all.map((d) => [d.date, { byte: d.bytes, geraete: d.devices, leitungen: d.lines, abgewiesen: d.refused }])) });
      if (text === this.saved) return;
      try { await writeSafe(this.file, text); this.saved = text; this.failing = false; } catch { if (!this.failing) this.log('Die Tageszahlen lassen sich nicht schreiben'); this.failing = true; }
    });
  }
}
