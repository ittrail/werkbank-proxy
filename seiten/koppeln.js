/* Öffnet Werkbank mit der Einladung aus dem Teil hinter dem #. Er verlässt den Browser nur über den Knopf oder die Zwischenablage. */
(() => {
  const root = document.documentElement, secret = location.hash.slice(1);
  // 81 Byte in Base64 ohne Auffüllung sind 108 Zeichen, siehe docs/VERBINDUNGEN.md, Kopplung. Hinter „~“ folgt der Zugangscode, wenn der Proxy einen verlangt
  if (root.dataset.seite === 'koppeln') root.dataset.lage = !secret ? 'fehlt' : /^[\w-]{108}(~[\w-]{18,92})?$/.test(secret) ? 'da' : 'kaputt';
  const TITLE = { de: document.title, en: document.querySelector('meta[name="title-en"]')?.content };
  const speak = (lang) => {
    root.lang = root.dataset.lang = lang;
    document.title = TITLE[lang] ?? document.title;
    for (const b of document.querySelectorAll('.sprache button')) b.setAttribute('aria-pressed', String(b.lang === lang));
  };
  // Sofort, noch vor dem Zeichnen: sonst blitzen beide Sprachen auf
  speak((navigator.languages ?? [navigator.language]).find((l) => /^(de|en)/i.test(l))?.slice(0, 2).toLowerCase() ?? 'en');

  addEventListener('DOMContentLoaded', () => {
    speak(root.lang);
    for (const b of document.querySelectorAll('.sprache button')) b.addEventListener('click', () => speak(b.lang));
    // Nicht dem # folgen: Dort steht die Einladung, sie ginge sonst verloren
    document.querySelector('.sprung').addEventListener('click', (e) => { e.preventDefault(); document.getElementById('inhalt').focus(); });
    if (root.dataset.lage !== 'da') return;
    if (!/Windows/.test(navigator.userAgent)) for (const e of document.querySelectorAll('.anderes')) e.hidden = false;
    for (const a of document.querySelectorAll('.auf')) {
      a.href = `werkbank://koppeln/${location.host}#${secret}`;
      a.addEventListener('click', () => {
        document.querySelector('.wand').classList.add('verbunden');
        for (const e of document.querySelectorAll('.danach')) e.textContent = e.dataset.text;
      });
    }
    for (const b of document.querySelectorAll('.kopie')) {
      const text = b.textContent;
      b.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(location.href); b.textContent = b.dataset.ok; } catch { b.textContent = b.dataset.nein; }
        setTimeout(() => { b.textContent = text; }, 4000);
      });
    }
  });
})();
