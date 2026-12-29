// Headless Chrome E2E test for Netflix Dual Subs UI:
// Verifies dual subtitles, literal AI batch translation + persistent caching (zero extra calls
// on reload), external .srt upload + timing offset (+/-0.5s), opaque backdrop toggle,
// vertical position slider, hover dictionary, and AI word explanation.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(ROOT, 'ext');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!fs.existsSync(CHROME)) {
  console.log('Skipping E2E test: Chrome not found at', CHROME);
  process.exit(0);
}

const MOVIE = '80000001';
const VTT = [
  'WEBVTT',
  '',
  '00:00:01.000 --> 00:00:04.000',
  'Okay, we need to figure it out before tomorrow.',
  '',
  '00:00:05.000 --> 00:00:08.000',
  'Trust me, I can pull it off.',
  '',
].join('\n');

const SRT = [
  '1',
  '00:00:02,000 --> 00:00:04,500',
  'Musicians do not retire.',
  '',
  '2',
  '00:00:05,000 --> 00:00:08,000',
  'I can pull it off easily.',
  '',
].join('\r\n');

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>E2E Demo</title>
<link rel="stylesheet" href="/ext/styles.css">
<style>html,body{margin:0;height:100%;background:#000}video{position:fixed;inset:0;width:100%;height:100%}</style>
</head><body>
<video></video>
<script>
(() => {
  window.__consoleIssues = [];
  const origWarn = console.warn.bind(console);
  const origErr = console.error.bind(console);
  console.warn = (...a) => { window.__consoleIssues.push(['warn', ...a.map(String)].join(' ')); origWarn(...a); };
  console.error = (...a) => { window.__consoleIssues.push(['error', ...a.map(String)].join(' ')); origErr(...a); };
  const store = { nds_ai: 'claude', nds_saved: [], nds_settings: { jaBlur: false, jaBottom: true, jaMode: 'literal', showEn: false, subBackdrop: 'none' } };
  const cache = {};
  window.__metrics = { literalCalls: 0, cacheGets: 0, cacheSets: 0, extSubSets: 0 };
  const pick = k => k == null ? { ...store } : Object.fromEntries([].concat(k).filter(x => x in store).map(x => [x, store[x]]));
  const get = (k, cb) => { const r = pick(k); if (cb) setTimeout(() => cb(r)); return Promise.resolve(r); };
  const reply = m => {
    if (m.type === 'fetchText') return fetch(m.url).then(r => r.text()).then(text => ({ ok: true, text }));
    if (m.type === 'cacheGet') {
      window.__metrics.cacheGets++;
      const hits = {};
      for (const k of (m.keys || [])) if (k in cache) hits[k] = cache[k];
      return Promise.resolve({ ok: true, hits });
    }
    if (m.type === 'cacheSet') {
      window.__metrics.cacheSets++;
      Object.assign(cache, m.entries || {});
      return Promise.resolve({ ok: true });
    }
    if (m.type === 'extSubGet') return Promise.resolve({ ok: true, sub: null });
    if (m.type === 'extSubSet') { window.__metrics.extSubSets++; return Promise.resolve({ ok: true }); }
    if (m.type === 'searchSubtitles') {
      window.__metrics.searchCalls = (window.__metrics.searchCalls || 0) + 1;
      return Promise.resolve({
        ok: true,
        resolved: { imdbId: 'tt2361509', title: 'The Intern', year: 2015, type: 'movie' },
        candidates: [
          { id: 'stremio:1', provider: 'stremio', url: 'https://subs5.strem.io/1', fileName: 'The.Intern.2015.BluRay.srt', label: 'BluRay · 23.98fps · SPARKS' },
          { id: 'stremio:2', provider: 'stremio', url: 'https://subs5.strem.io/2', fileName: 'The.Intern.2015.WEB-DL.HI.srt', label: 'WEB-DL · 23.98fps · HI · EVO' },
        ],
        pickedIndex: 0,
        subtitle: { name: 'The.Intern.2015.BluRay.srt', text: '1\\n00:00:05,000 --> 00:00:08,000\\nFreud said, love and work.\\n' },
      });
    }
    if (m.type === 'downloadSubtitle') {
      window.__metrics.downloadCalls = (window.__metrics.downloadCalls || 0) + 1;
      return Promise.resolve({
        ok: true,
        subtitle: { name: m.candidate.fileName, text: '1\\n00:00:05,000 --> 00:00:08,000\\nWork and love. That is all there is.\\n' },
      });
    }
    if (m.type === 'translateLiteral') {
      window.__metrics.literalCalls++;
      const lines = (m.prompt.split('[translate]\\n')[1] || '').split('\\n').filter(Boolean);
      const items = lines.map((l, i) => ({ i, t: '直訳:' + l.replace(/^\\d+:\\s*/, '') }));
      return Promise.resolve({ ok: true, text: JSON.stringify({ items }) });
    }
    if (m.type === 'gtranslate') return Promise.resolve({ ok: true, texts: m.texts.map(t => 'MT:' + t) });
    if (m.type === 'claude') {
      return Promise.resolve({ ok: true, text: '\`\`\`json\\n' + JSON.stringify({
        meaning: 'うまくやってのける', usage: '難しいことをやり遂げる表現',
        toFriend: '◎', toColleague: '○', toSuperior: '△', pattern: 'pull ~ off',
        exampleTo: '友人に', example: 'You pulled it off!', exampleJa: 'やり遂げたね！',
      }) + '\\n\`\`\`' });
    }
    return Promise.resolve({ ok: true });
  };
  window.chrome = {
    runtime: { id: 'e2e', getURL: p => '/ext/' + p, sendMessage: (m, cb) => { const p = reply(m); if (cb) p.then(cb); return p; } },
    storage: { local: { get, set: o => { Object.assign(store, o); return Promise.resolve(); }, remove: () => Promise.resolve() }, onChanged: { addListener() {} } },
  };
  let t = 6, paused = false;
  window.__setT = x => { t = x; };
  addEventListener('DOMContentLoaded', () => {
    const v = document.querySelector('video');
    Object.defineProperty(v, 'currentTime', { get: () => t, set: x => { t = x; } });
    Object.defineProperty(v, 'paused', { get: () => paused });
    Object.defineProperty(v, 'duration', { get: () => 600 });
    v.pause = () => { paused = true; }; v.play = () => { paused = false; return Promise.resolve(); };
  });
  addEventListener('message', e => { if (e.data && e.data.__nds === 'seek') t = e.data.ms / 1000; });
})();
</script>
<script src="/ext/lib.js"></script>
<script src="/ext/content.js"></script>
<script>
  setTimeout(() => postMessage({ __nds: 'tracks', site: 'netflix', movieId: '${MOVIE}',
    tracks: [{ lang: 'en', type: 'subtitles', forced: false, urls: { 'webvtt-lssdh-ios8': '/en.vtt' } }] }, '*'), 200);
</script>
</body></html>`;

const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (u.startsWith('/ext/')) {
    const f = path.join(EXT, path.normalize(u.slice(5)));
    if (!f.startsWith(EXT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }[path.extname(f)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }); return fs.createReadStream(f).pipe(res);
  }
  if (u === '/en.vtt') { res.writeHead(200, { 'content-type': 'text/vtt' }); return res.end(VTT); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nds-e2e-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1440,810', 'about:blank']);
const wsUrl = await new Promise((resolve, reject) => {
  let err = '';
  chrome.stderr.on('data', d => { err += d; const m = err.match(/ws:\/\/[^\s]+/); if (m) resolve(m[0]); });
  chrome.on('exit', c => reject(new Error('Chrome exited ' + c + '\n' + err)));
});
const port = new URL(wsUrl).port;
const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
let seq = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, m => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});
const sleep = ms => new Promise(r => setTimeout(r, ms));
const js = async expr => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
const until = async (expr, what, ms = 10000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await js(expr)) return;
  throw new Error('timed out waiting for ' + what);
};

try {
  await send('Page.navigate', { url: `${base}/watch/${MOVIE}` });
  await until(`document.querySelectorAll('.nds-row').length === 2`, '2 subtitle rows');
  await until(`/直訳:Trust me/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, 'literal Japanese subtitle');

  const enText = await js(`document.querySelector('#nds-sub .nds-en').textContent`);
  const jaText = await js(`document.querySelector('#nds-sub .nds-ja').textContent`);
  assert.match(enText, /Trust me, I can pull it off\./);
  assert.match(jaText, /直訳:Trust me, I can pull it off\./);
  const m1 = await js(`window.__metrics`);
  assert.equal(m1.literalCalls, 1, 'should batch both cues into 1 literal AI call');
  assert.ok(m1.cacheSets >= 1, 'should write literal translations to cache');
  console.log('✓ Dual subtitles & batched AI literal translation + caching');

  // Switch to machine translation and back to literal -> should hit cache (0 extra AI calls)
  await js(`(() => {
    const sel = document.querySelector('[data-k="jaMode"]');
    sel.value = 'machine'; sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(`/MT:Trust me/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, 'machine translation switch');
  await js(`(() => {
    const sel = document.querySelector('[data-k="jaMode"]');
    sel.value = 'literal'; sel.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until(`/直訳:Trust me/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, 'literal cache restore');
  const m2 = await js(`window.__metrics`);
  assert.equal(m2.literalCalls, 1, 'switching back to literal must reuse cached translation with 0 extra AI calls');
  console.log('✓ Switching modes & zero extra API calls on cached literal lines');

  // Test 1-button EN toggle (sidebar + on-player pill), KeyE shortcut, paused instant toggle,
  // zero vertical jump on Japanese line, transcript spoiler blur, and input guard
  const enCheck = await js(`(() => {
    const v = document.querySelector('video');
    v.pause();
    const root = document.querySelector('#nds-root');
    const enEl = document.querySelector('#nds-sub .nds-en');
    const jaEl = document.querySelector('#nds-sub .nds-ja');
    const renEl = document.querySelector('.nds-row .nds-ren');
    const rowEl = document.querySelector('.nds-row');
    const enBtn = document.querySelector('.nds-en-btn');
    const enPill = document.querySelector('#nds-en-pill');

    // Verify legacy showEn:false in storage was ignored (EN starts ON) and subBackdrop upgraded to semi
    const startedEnOn = !root.classList.contains('nds-noen') && enPill.textContent === 'EN';
    const upgradedSemi = root.classList.contains('nds-bg-semi');

    const jaBefore = jaEl.getBoundingClientRect().top;
    // 1) Click sidebar EN button while video is paused
    enBtn.click();
    const hiddenByBtn = root.classList.contains('nds-noen')
      && (getComputedStyle(enEl).display === 'none' || getComputedStyle(enEl).visibility === 'hidden')
      && getComputedStyle(jaEl).visibility === 'visible'
      && getComputedStyle(jaEl).display !== 'none'
      && enBtn.getAttribute('aria-pressed') === 'false'
      && enPill.textContent === 'EN OFF';
    const jaAfter = jaEl.getBoundingClientRect().top;
    const noVerticalJump = Math.abs(jaBefore - jaAfter) < 1;
    const transcriptBlurred = /blur\\(/.test(getComputedStyle(renEl).filter);

    // Clicking a row peeks its blurred English text
    rowEl.click();
    const peekUnblurred = rowEl.classList.contains('nds-peek') && getComputedStyle(renEl).filter === 'none';

    // Restore EN via sidebar button (still paused)
    enBtn.click();
    const restoredByBtn = !root.classList.contains('nds-noen')
      && getComputedStyle(enEl).visibility === 'visible'
      && getComputedStyle(renEl).filter === 'none'
      && enBtn.getAttribute('aria-pressed') === 'true';

    // 2) Close sidebar and toggle via floating on-player EN pill
    document.querySelector('.nds-close').click();
    const pillVisibleClosed = getComputedStyle(enPill).display !== 'none';
    enPill.click();
    const hiddenByPill = root.classList.contains('nds-noen') && enPill.getAttribute('aria-pressed') === 'false';
    enPill.click();
    const restoredByPill = !root.classList.contains('nds-noen') && enPill.getAttribute('aria-pressed') === 'true';
    document.querySelector('#nds-open').click();

    // 3) Keyboard shortcut E on window toggles EN, but is ignored inside input or with Ctrl
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true }));
    const hiddenByKey = root.classList.contains('nds-noen');
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true }));
    const restoredByKey = !root.classList.contains('nds-noen');

    // Ctrl+E ignored
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', ctrlKey: true, bubbles: true }));
    const ctrlIgnored = !root.classList.contains('nds-noen');

    // KeyE inside text input ignored
    const inp = document.querySelector('.nds-ext-q');
    inp.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyE', key: 'e', bubbles: true }));
    const inputIgnored = !root.classList.contains('nds-noen');

    window.__setT(6);
    v.play();
    return {
      startedEnOn, upgradedSemi,
      hiddenByBtn, noVerticalJump, transcriptBlurred, peekUnblurred, restoredByBtn,
      pillVisibleClosed, hiddenByPill, restoredByPill,
      hiddenByKey, restoredByKey, ctrlIgnored, inputIgnored,
    };
  })()`);
  for (const [k, v] of Object.entries(enCheck)) {
    assert.equal(v, true, `EN toggle check failed: ${k}`);
  }
  await sleep(50);
  await js(`window.__setT(6)`);
  console.log('✓ 1-button EN toggle (sidebar + on-player pill), KeyE shortcut, paused zero-jump, transcript blur, and input guard');

  // Verify the [x] clear-external-subtitle row is hidden before any external sub is loaded
  await js(`document.querySelector('.nds-extbtn').click()`);
  const clearHiddenBefore = await js(`getComputedStyle(document.querySelector('.nds-ext-file')).display === 'none'`);
  assert.equal(clearHiddenBefore, true, 'clear external subtitle row must be hidden when no external sub is loaded');

  // Test 1-click subtitle search & auto-load + candidate switcher
  await js(`(() => {
    const q = document.querySelector('.nds-ext-q');
    q.value = 'マイ・インターン (字幕版)';
    q.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('.nds-ext-fetch').click();
  })()`);
  await until(`/Freud said, love and work/.test(document.querySelector('#nds-sub .nds-en').textContent)`, '1-click fetched subtitle');
  await until(`/直訳:Freud said/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, '1-click literal Japanese');
  const candCount = await js(`document.querySelectorAll('.nds-cand').length`);
  assert.equal(candCount, 2, 'candidate switcher should show 2 candidates');
  const clearVisibleAfter = await js(`getComputedStyle(document.querySelector('.nds-ext-file')).display !== 'none'`);
  assert.equal(clearVisibleAfter, true, 'active file row should be visible once external sub is loaded');

  // Switch to candidate #2 in 1 click
  await js(`document.querySelector('.nds-cand[data-idx="1"]').click()`);
  await until(`/Work and love\\. That is all there is/.test(document.querySelector('#nds-sub .nds-en').textContent)`, 'switched candidate subtitle');
  console.log('✓ 1-click subtitle fetch, candidate switcher, and [hidden] clear-button fix');

  // Test external .srt drop/upload, timing offset, opaque backdrop, and vertical slider
  await js(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(SRT)}], 'the-intern.srt', { type: 'text/plain' }));
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
  })()`);
  await until(`/I can pull it off easily/.test(document.querySelector('#nds-sub .nds-en').textContent)`, 'external .srt loaded');
  await until(`/直訳:I can pull it off easily/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, 'external .srt literal Japanese');
  const extLabel = await js(`document.querySelector('.nds-ext-name').textContent`);
  assert.match(extLabel, /the-intern\.srt \(2\)/);

  // Timing offset +0.5s
  await js(`document.querySelector('.nds-off[data-d="500"]').click()`);
  const offText = await js(`document.querySelector('.nds-ext-off').textContent`);
  assert.equal(offText, '+0.5s');

  // Opaque backdrop toggle (for burned-in Prime Video Japan subtitles)
  await js(`document.querySelector('.nds-ext-cover').click()`);
  const hasOpaque = await js(`document.querySelector('#nds-root').classList.contains('nds-bg-opaque')`);
  assert.equal(hasOpaque, true);

  // Vertical position slider adjustment
  await js(`(() => {
    const sl = document.querySelector('input[data-k="subPos"]');
    sl.value = '16'; sl.dispatchEvent(new Event('input', { bubbles: true })); sl.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const subBottom = await js(`document.querySelector('#nds-root').style.getPropertyValue('--nds-sub-bottom')`);
  assert.equal(subBottom, '16vh');
  console.log('✓ External .srt drag-and-drop, timing offset, opaque backdrop, and vertical position slider');

  // Regression test: loading a long subtitle file while PAUSED mid-movie must immediately
  // translate the current cue (e.g. cue #60) instead of starting from cue #0 and stalling!
  await js(`(() => {
    const v = document.querySelector('video');
    v.pause();
    window.__setT(301); // cue #60 starts at 300s (00:05:00)
    const lines = [];
    for (let i = 0; i < 80; i++) {
      const s = i * 5;
      const fmt = sec => {
        const m = Math.floor(sec / 60), r = sec % 60;
        return '00:' + String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0') + ',000';
      };
      lines.push((i + 1) + '\\n' + fmt(s) + ' --> ' + fmt(s + 4) + '\\nMid-movie line number ' + i + '.');
    }
    const dt = new DataTransfer();
    dt.items.add(new File([lines.join('\\n\\n')], 'mid-movie.srt', { type: 'text/plain' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  })()`);
  await until(`/Mid-movie line number 60/.test(document.querySelector('#nds-sub .nds-en').textContent)`, 'mid-movie paused EN cue #60');
  await until(`/直訳:Mid-movie line number 60/.test(document.querySelector('#nds-sub .nds-ja').textContent)`, 'mid-movie paused JA cue #60');
  console.log('✓ Mid-movie paused subtitle load immediately translates current cue');

  // Test word lookup with markdown-fenced JSON from Claude, then simulated extension reload (orphaned tab)
  await js(`(() => {
    const w = document.querySelector('#nds-sub .nds-en .nds-w');
    w.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    w.click();
  })()`);
  await until(`/うまくやってのける/.test(document.querySelector('#nds-pop .nds-ctx')?.textContent || '')`, 'fenced JSON AI context lookup');

  await js(`(() => {
    window.chrome.runtime.id = '';
    const words = document.querySelectorAll('#nds-sub .nds-en .nds-w');
    const w2 = words[words.length - 1];
    w2.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    w2.click();
  })()`);
  await until(`/再読み込み ⌘R/.test(document.querySelector('#nds-pop .nds-ctx')?.textContent || '')`, 'orphaned tab reload guidance in popup');
  // Wait for an interval tick while orphaned to verify zero console.warn/error spam
  await sleep(250);
  const issuesAfterOrphan = await js(`window.__consoleIssues`);
  assert.deepEqual(issuesAfterOrphan, [], 'orphaned extension reload must produce ZERO console.warn/error');
  console.log('✓ Context lookup handles fenced JSON, shows ⌘R reload message, and emits 0 warnings when orphaned');

  // Test clean auto-reattach (re-injecting content.js after reload): must tear down previous instance,
  // leave exactly ONE #nds-root, restore subtitles, and emit ZERO console warnings/errors!
  await js(`(async () => {
    window.chrome.runtime.id = 'e2e-reloaded';
    const src = await (await fetch('/ext/content.js')).text();
    const s = document.createElement('script');
    s.textContent = src;
    document.body.appendChild(s);
    setTimeout(() => postMessage({ __nds: 'tracks', site: 'netflix', movieId: '${MOVIE}',
      tracks: [{ lang: 'en', type: 'subtitles', forced: false, urls: { 'webvtt-lssdh-ios8': '/en.vtt' } }] }, '*'), 150);
  })()`);
  await until(`document.querySelectorAll('#nds-root').length === 1 && /Trust me, I can pull it off/.test(document.querySelector('#nds-sub .nds-en')?.textContent || '')`, 'clean re-mount after reload');
  const remountState = await js(`({ roots: document.querySelectorAll('#nds-root').length, issues: window.__consoleIssues })`);
  assert.equal(remountState.roots, 1, 're-injected content.js must leave exactly 1 #nds-root');
  assert.deepEqual(remountState.issues, [], 're-injection must emit ZERO console.warn/error');
  console.log('✓ Re-injecting content.js tears down cleanly with exactly 1 #nds-root and 0 console warnings');
} finally {
  ws.close(); chrome.kill(); server.close();
  setTimeout(() => fs.rmSync(profile, { recursive: true, force: true }), 500);
}
console.log('\nAll E2E browser checks passed.');
