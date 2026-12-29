// Fetches subtitle files for the content script (avoids CORS problems on the CDN),
// resolves titles -> IMDb ID -> zero-key English subtitles (Stremio OSv3 + OpenSubtitles REST),
// translates text (AI literal batches + Google Translate fallback), caches translations
// and external subtitles in IndexedDB, and manages daily backups.
importScripts('keystore.js', 'lib.js');
const N = self.NDS;

// Older versions kept the API keys in chrome.storage.local, which content scripts can
// read; move them into the keystore once and set the flag content.js looks at.
(async () => {
  const old = await chrome.storage.local.get(['nds_claude_key', 'nds_gemini_key']);
  if (old.nds_claude_key) await keystore.set('claude', old.nds_claude_key);
  if (old.nds_gemini_key) await keystore.set('gemini', old.nds_gemini_key);
  if ('nds_claude_key' in old || 'nds_gemini_key' in old) await chrome.storage.local.remove(['nds_claude_key', 'nds_gemini_key']);
  await keystore.updateFlag();
})().catch(e => console.warn('[NDS] key migration', e));

// ---------- IndexedDB cache (shared across Netflix / YouTube / Prime Video) ----------
// Keeps literal translations (zero extra requests on rewinds/replays/reloads) and
// uploaded external subtitles per video without bloating chrome.storage.local or backups.
const cacheDb = (() => {
  const MAX_TRANSLATIONS = 50000;
  const MAX_EXTSUBS = 100;
  const open = new Promise((resolve, reject) => {
    const req = indexedDB.open('nds-cache', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('translations')) db.createObjectStore('translations');
      if (!db.objectStoreNames.contains('extsubs')) db.createObjectStore('extsubs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  async function getMany(keys) {
    if (!Array.isArray(keys) || !keys.length) return {};
    const db = await open;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('translations', 'readonly');
      const store = tx.objectStore('translations');
      const hits = {};
      for (const k of keys) {
        const req = store.get(k);
        req.onsuccess = () => { if (req.result && typeof req.result.t === 'string') hits[k] = req.result.t; };
      }
      tx.oncomplete = () => resolve(hits);
      tx.onerror = () => reject(tx.error);
    });
  }

  let writeCount = 0;
  async function setMany(entries) {
    const pairs = Object.entries(entries || {}).filter(([, v]) => typeof v === 'string' && v.trim());
    if (!pairs.length) return;
    const db = await open;
    const now = Date.now();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('translations', 'readwrite');
      const store = tx.objectStore('translations');
      for (const [k, t] of pairs) store.put({ t, at: now }, k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    if (++writeCount % 25 === 0) pruneStore('translations', MAX_TRANSLATIONS).catch(() => {});
  }

  async function clearTranslations() {
    const db = await open;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('translations', 'readwrite');
      tx.objectStore('translations').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function countTranslations() {
    const db = await open;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('translations', 'readonly');
      const req = tx.objectStore('translations').count();
      tx.oncomplete = () => resolve(req.result || 0);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function getExtSub(movieId) {
    if (!movieId) return null;
    const db = await open;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('extsubs', 'readonly');
      const req = tx.objectStore('extsubs').get(String(movieId));
      tx.oncomplete = () => resolve(req.result || null);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function setExtSub(movieId, payload) {
    if (!movieId) return;
    const db = await open;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('extsubs', 'readwrite');
      const store = tx.objectStore('extsubs');
      if (!payload || !payload.text) store.delete(String(movieId));
      else store.put({ name: payload.name || '', text: payload.text, offsetMs: Number(payload.offsetMs) || 0, at: Date.now() }, String(movieId));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    pruneStore('extsubs', MAX_EXTSUBS).catch(() => {});
  }

  async function pruneStore(name, maxEntries) {
    const db = await open;
    const total = await new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readonly');
      const req = tx.objectStore(name).count();
      tx.oncomplete = () => resolve(req.result || 0);
      tx.onerror = () => reject(tx.error);
    });
    if (total <= maxEntries) return;
    const drop = Math.max(1, Math.floor(total - maxEntries * 0.9));
    const items = await new Promise((resolve, reject) => {
      const out = [];
      const tx = db.transaction(name, 'readonly');
      const req = tx.objectStore(name).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        out.push([cur.key, (cur.value && cur.value.at) || 0]);
        cur.continue();
      };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
    });
    items.sort((a, b) => a[1] - b[1]);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      for (const [k] of items.slice(0, drop)) store.delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  return { getMany, setMany, clearTranslations, countTranslations, getExtSub, setExtSub };
})();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'fetchText') {
    fetch(msg.url, { credentials: 'omit' })
      .then(r => (r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))))
      .then(text => sendResponse({ ok: true, text }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true; // async response
  }
  if (msg && msg.type === 'openOptions') {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (msg && msg.type === 'claude') {
    claude(msg)
      .then(text => sendResponse({ ok: true, text }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'gemini') {
    gemini(msg)
      .then(text => sendResponse({ ok: true, text }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'translateLiteral') {
    translateLiteral(msg)
      .then(text => sendResponse({ ok: true, text }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'geminiBench') {
    geminiBench(msg)
      .then(results => sendResponse({ ok: true, results }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'backupNow') {
    writeBackup(true).then(n => sendResponse({ ok: true, n })).catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'restore') {
    restoreBackup(msg.backup).then(r => sendResponse({ ok: true, ...r })).catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'gtranslate') {
    gtranslateLines(msg.texts, msg.tl)
      .then(texts => sendResponse({ ok: true, texts }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'cacheGet') {
    cacheDb.getMany(msg.keys)
      .then(hits => sendResponse({ ok: true, hits }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'cacheSet') {
    cacheDb.setMany(msg.entries)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'cacheStats') {
    cacheDb.countTranslations()
      .then(count => sendResponse({ ok: true, count }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'cacheClear') {
    cacheDb.clearTranslations()
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'extSubGet') {
    cacheDb.getExtSub(msg.movieId)
      .then(sub => sendResponse({ ok: true, sub }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'extSubSet') {
    cacheDb.setExtSub(msg.movieId, msg.payload)
      .then(() => sendResponse({ ok: true }))
      .catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg && msg.type === 'searchSubtitles') {
    searchAndAutoLoadSubtitles(msg.query)
      .then(r => sendResponse({ ok: true, ...r }))
      .catch(e => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }
  if (msg && msg.type === 'downloadSubtitle') {
    downloadSubtitleCandidate(msg.candidate)
      .then(subtitle => sendResponse({ ok: true, subtitle }))
      .catch(e => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }
});

// ---------- One-click English subtitle search & download (zero API key) ----------
const WIKI_API_UA = 'NetflixDualSubs/0.3 (https://github.com/ryokotaka/netflix-dual-subs)';

async function fetchJson(url, opts = {}) {
  const r = await fetch(url, { credentials: 'omit', ...opts });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function imdbSuggest(query, info) {
  const q = String(query || '').trim();
  if (!q) return null;
  const first = /^[a-z0-9]/i.test(q) ? q[0].toLowerCase() : 'x';
  const url = `https://v3.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(q)}.json`;
  const data = await fetchJson(url);
  return N.pickImdbSuggestion(data, info);
}

async function resolveViaJaWikipedia(title, info) {
  const headers = { 'Api-User-Agent': WIKI_API_UA };
  for (const suffix of [' 映画', '']) {
    try {
      const sUrl = `https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(title + suffix)}&srlimit=3&format=json&origin=*`;
      const sData = await fetchJson(sUrl, { headers });
      const hits = (sData && sData.query && sData.query.search) || [];
      if (!hits.length) continue;
      const titles = hits.map(h => h.title).join('|');
      const pUrl = `https://ja.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(titles)}&prop=pageprops|langlinks&lllang=en&format=json&origin=*`;
      const pData = await fetchJson(pUrl, { headers });
      const pages = Object.values((pData && pData.query && pData.query.pages) || {});
      for (const page of pages) {
        const qid = page.pageprops && page.pageprops.wikibase_item;
        if (qid) {
          try {
            const wd = await fetchJson(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims|labels&languages=en&format=json&origin=*`, { headers });
            const ent = wd && wd.entities && wd.entities[qid];
            const p345 = ent && ent.claims && ent.claims.P345 && ent.claims.P345[0] && ent.claims.P345[0].mainsnak && ent.claims.P345[0].mainsnak.datavalue && ent.claims.P345[0].mainsnak.datavalue.value;
            if (p345 && /^tt\d+$/i.test(p345)) {
              const enLabel = (ent.labels && ent.labels.en && ent.labels.en.value) || title;
              return { imdbId: p345.toLowerCase(), title: enLabel, year: info.year || null, type: info.isSeries ? 'series' : 'movie' };
            }
          } catch (e) { /* Wikidata rate-limited: fall through to English langlink */ }
        }
        const enLink = page.langlinks && page.langlinks[0] && page.langlinks[0]['*'];
        if (enLink) {
          const enTitle = enLink.replace(/\s*\([^)]*(?:film|movie|TV series|miniseries|television)[^)]*\)\s*$/i, '').trim();
          const hit = await imdbSuggest(enTitle, { ...info, cleanTitle: enTitle });
          if (hit) return hit;
        }
      }
    } catch (e) { /* try next suffix */ }
  }
  return null;
}

async function resolveViaCinemeta(title, info) {
  const types = info.isSeries ? ['series', 'movie'] : ['movie', 'series'];
  for (const t of types) {
    try {
      const data = await fetchJson(`https://v3-cinemeta.strem.io/catalog/${t}/top/search=${encodeURIComponent(title)}.json`);
      const metas = (data && Array.isArray(data.metas)) ? data.metas : [];
      const hit = metas.find(m => m && /^tt\d+$/i.test(m.imdb_id || m.id || ''));
      if (hit) {
        const y = hit.releaseInfo ? parseInt(String(hit.releaseInfo).slice(0, 4), 10) : null;
        return { imdbId: (hit.imdb_id || hit.id).toLowerCase(), title: hit.name || title, year: Number.isFinite(y) ? y : null, type: t };
      }
    } catch (e) { /* ignore */ }
  }
  return null;
}

async function resolveTitleToImdb(info) {
  if (info.imdbId) {
    return { imdbId: info.imdbId, title: info.cleanTitle || info.imdbId, year: info.year || null, type: info.isSeries ? 'series' : 'movie' };
  }
  const q = info.cleanTitle;
  if (!q) throw new Error('作品名を入力してください');

  // 1) IMDb suggest handles both English and Japanese titles directly
  try {
    const hit = await imdbSuggest(q, info);
    if (hit) return hit;
  } catch (e) { /* fall through */ }

  // 2) Japanese Wikipedia -> Wikidata P345 / English langlink -> IMDb suggest
  if (/[\u3040-\u30ff\u4e00-\u9faf]/.test(q)) {
    const wpHit = await resolveViaJaWikipedia(q, info);
    if (wpHit) return wpHit;
  }

  // 3) Stremio Cinemeta catalog fallback
  const cmHit = await resolveViaCinemeta(q, info);
  if (cmHit) return cmHit;

  throw new Error(`作品が見つかりませんでした: ${q}`);
}

async function fetchSubtitleCandidates(resolved, info) {
  const all = [];
  const isSeries = info.isSeries || (resolved.type === 'series' && info.season != null && info.episode != null);
  const imdbId = resolved.imdbId;

  // Provider 1: Stremio OpenSubtitles v3 (UTF-8 cleaned, zero-key)
  try {
    const stremioUrl = isSeries
      ? `https://opensubtitles-v3.strem.io/subtitles/series/${encodeURIComponent(imdbId)}:${info.season}:${info.episode}.json`
      : `https://opensubtitles-v3.strem.io/subtitles/movie/${encodeURIComponent(imdbId)}.json`;
    const data = await fetchJson(stremioUrl);
    all.push(...N.normalizeStremioSubtitles(data));
  } catch (e) {
    console.warn('[NDS] Stremio OSv3 lookup failed', e);
  }

  // Provider 2: OpenSubtitles Legacy REST (fallback or supplement when < 3 hits)
  if (all.length < 3) {
    try {
      const numId = imdbId.replace(/^tt/i, '');
      const osUrl = isSeries
        ? `https://rest.opensubtitles.org/search/episode-${info.episode}/imdbid-${numId}/season-${info.season}/sublanguageid-eng`
        : `https://rest.opensubtitles.org/search/imdbid-${numId}/sublanguageid-eng`;
      const data = await fetchJson(osUrl, { headers: { 'X-User-Agent': 'TemporaryUserAgent' } });
      all.push(...N.normalizeOpenSubtitlesRest(data));
    } catch (e) {
      console.warn('[NDS] OpenSubtitles REST lookup failed', e);
    }
  }

  return N.rankSubtitleCandidates(all, 8);
}

async function downloadSubtitleCandidate(candidate) {
  if (!candidate || !candidate.url) throw new Error('無効な字幕候補です');
  const r = await fetch(candidate.url, { credentials: 'omit' });
  if (!r.ok) throw new Error('字幕ダウンロード失敗 HTTP ' + r.status);
  const buf = await r.arrayBuffer();
  const extracted = await N.extractSubtitleFromBytes(buf, candidate.fileName || 'subtitle.srt');
  const cues = N.stripSubtitleAds(N.parseSubtitles(extracted.text));
  if (!cues.length) throw new Error('字幕ファイルに有効なセリフがありませんでした');
  return { name: extracted.name || candidate.fileName || 'subtitle.srt', text: extracted.text, cueCount: cues.length };
}

async function searchAndAutoLoadSubtitles(query) {
  const info = N.parseTitleQuery(query);
  const resolved = await resolveTitleToImdb(info);
  const candidates = await fetchSubtitleCandidates(resolved, info);
  if (!candidates.length) {
    throw new Error(`英語字幕が見つかりませんでした (${resolved.title}${resolved.year ? ' ' + resolved.year : ''})`);
  }
  let lastErr = null;
  for (let i = 0; i < Math.min(3, candidates.length); i++) {
    try {
      const subtitle = await downloadSubtitleCandidate(candidates[i]);
      return { resolved, candidates, pickedIndex: i, subtitle };
    } catch (e) {
      lastErr = e;
      console.warn('[NDS] subtitle candidate download failed, trying next', i, e);
    }
  }
  throw lastErr || new Error('英語字幕のダウンロードに失敗しました');
}

// Unofficial endpoint (the one browser translators use): no key, no billing, but it
// can rate-limit (HTTP 429) or go away. The caller falls back to YouTube tlang / Chrome's translator.
async function gtranslate(text, tl = 'ja') {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=${encodeURIComponent(tl)}&dt=t&q=` + encodeURIComponent(text);
  const r = await fetch(url, { credentials: 'omit' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  return d[0].map(s => s[0] || '').join('');
}

// Batched literal subtitle translation using whichever AI key is configured (Claude or Gemini).
async function translateLiteral({ provider, system, prompt, schema, geminiSchema, count }) {
  const useClaude = provider === 'claude' || (!provider && !!(await keystore.get('claude')));
  if (useClaude) {
    return claude({ system, prompt, schema, maxTokens: 2048, usageTarget: `[literal] ${count || 0} lines` });
  }
  return gemini({ system, prompt, schema: geminiSchema || schema });
}

// Claude API (key from the Claude Console, saved in the settings). Prepaid credits with
// auto-reload off, so it can't cost more than was bought. Raw HTTP because this
// extension has no build step to bundle the SDK.
async function claude({ system, prompt, schema, maxTokens = 1024, usageTarget }) {
  const key = await keystore.get('claude');
  if (!key) throw new Error('no Claude API key');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2026-10-21',
      'anthropic-dangerous-direct-browser-access': 'true', // requests from an extension carry an Origin header
    },
    body: JSON.stringify({
      model: 'claude-haiku-5-5',
      max_tokens: maxTokens,
      thinking: { type: 'disabled' }, // a short lookup: answer right away (allowed at effort high or below)
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 800));
  const d = await r.json();
  if (d.usage) recordUsage(d.usage, usageTarget || (prompt.match(/(?:対象|Target): (.*)$/m) || [])[1] || '');
  if (d.stop_reason === 'refusal') throw new Error('refusal');
  return d.content.filter(b => b.type === 'text').map(b => b.text).join('');
}

// Usage log for the settings page, from the token counts every response already
// carries (no extra requests). Claude Haiku 5.5 price per million tokens for prompts
// of 100K tokens or fewer (Anthropic price list, 2026-10).
const HAIKU_PRICE = { input: 0.10, output: 0.50 };
let usageQueue = Promise.resolve(); // one read-modify-write at a time
function recordUsage(u, target) {
  usageQueue = usageQueue.then(async () => {
    const input = u.input_tokens || 0, output = u.output_tokens || 0;
    const cost = (input * HAIKU_PRICE.input + output * HAIKU_PRICE.output) / 1e6;
    const { nds_usage: s = { count: 0, input: 0, output: 0, cost: 0, since: Date.now(), recent: [] } } =
      await chrome.storage.local.get('nds_usage');
    s.count++; s.input += input; s.output += output; s.cost += cost;
    s.recent = [{ at: Date.now(), target, input, output, cost }, ...s.recent].slice(0, 20);
    await chrome.storage.local.set({ nds_usage: s });
  }).catch(e => console.warn('[NDS] usage log', e));
}

// Smoothly re-attach content scripts to already-open Netflix / YouTube / Prime Video tabs
// whenever the extension is installed or reloaded, so open tabs do not become orphaned.
const SUPPORTED_TAB_URLS = [
  'https://www.netflix.com/*',
  '*://*.youtube.com/*',
  '*://*.amazon.co.jp/*',
  '*://*.primevideo.com/*',
  '*://*.amazon.com/*',
];

let reattachInFlight = null;
async function reattachOpenTabs() {
  if (reattachInFlight) return reattachInFlight;
  reattachInFlight = (async () => {
    if (!chrome.tabs || !chrome.scripting) return;
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_URLS });
    } catch (e) { return; }
    for (const tab of tabs) {
      if (!tab || !tab.id || tab.discarded) continue;
      try {
        await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['styles.css'] });
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['inject.js'], world: 'MAIN' });
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['lib.js', 'content.js'], world: 'ISOLATED' });
      } catch (e) { /* restricted, closing, or not yet ready — ignore silently */ }
    }
  })().finally(() => { reattachInFlight = null; });
  return reattachInFlight;
}

// chrome.storage.session survives normal MV3 service-worker idle restarts, but is cleared on
// every extension reload (chrome://extensions ↻ or chrome.runtime.reload()) and browser start.
// Using it guarantees open tabs are reattached once per reload without re-injecting on SW wake.
if (chrome.storage && chrome.storage.session) {
  chrome.storage.session.get('nds_reattached').then(({ nds_reattached }) => {
    if (nds_reattached) return;
    chrome.storage.session.set({ nds_reattached: Date.now() }).catch(() => {});
    reattachOpenTabs().catch(() => {});
  }).catch(() => {});
}

// the model choice rules may have changed with this version: pick again
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  chrome.storage.local.remove(['nds_gemini_model', 'nds_gemini_thinking']);
  // A fresh install starts with empty storage. Until the old backup is restored, the
  // automatic backup must not overwrite it (see writeBackup).
  if (reason === 'install') await chrome.storage.local.set({ nds_fresh_install: Date.now() });
  if (await autoRestore()) chrome.runtime.openOptionsPage(); // there: the result, and the API key fields
  if (chrome.storage && chrome.storage.session) {
    chrome.storage.session.set({ nds_reattached: Date.now() }).catch(() => {});
  }
  reattachOpenTabs().catch(() => {});
});

// tools/install.sh --with-backups puts backup files in restore/ next to the extension.
// When the extension starts with no learning data, it restores them by itself, so a
// reinstall needs no clicking through the settings page. Returns true if it restored.
async function autoRestore() {
  const cur = await chrome.storage.local.get(['nds_saved', 'nds_history', 'nds_ctx']);
  if ((cur.nds_saved || []).length || (cur.nds_history || []).length || Object.keys(cur.nds_ctx || {}).length) return false;
  let names;
  try { names = await (await fetch(chrome.runtime.getURL('restore/index.json'))).json(); } catch (e) { return false; } // none bundled
  let r = null;
  for (const name of names) {
    try { r = await restoreBackup(await (await fetch(chrome.runtime.getURL('restore/' + name))).json()); } catch (e) { console.warn('[NDS] auto restore', name, e); }
  }
  if (!r) return false;
  await chrome.storage.local.set({ nds_autorestore: { at: Date.now(), files: names, ...r } });
  return true;
}

// Gemini API (key from Google AI Studio, saved in the settings). On a key whose project
// has no billing set up, only the free tier is used, so it can never be charged.
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/';

// With thinking on, a lookup took ~20 s. Gemini 3 models take thinkingLevel, 2.x take
// thinkingBudget; try them in order and remember the first one the model accepts.
const THINKING = [{ thinkingLevel: 'minimal' }, { thinkingLevel: 'low' }, { thinkingBudget: 0 }, null];

async function gemini({ system, prompt, schema, model, _retried404 = false }) {
  const key = await keystore.get('gemini');
  const { nds_gemini_thinking: thinking = {} } = await chrome.storage.local.get('nds_gemini_thinking');
  if (!key) throw new Error('no Gemini API key');
  const explicitModel = !!model;
  model = model || await geminiModel(key);
  const saved = thinking[model] || 0; // per model: which THINKING entry it accepts
  for (let i = saved; i < THINKING.length; i++) {
    const generationConfig = { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.3 };
    if (THINKING[i]) generationConfig.thinkingConfig = THINKING[i];
    const r = await fetch(GEMINI + model + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        // instructions go in the prompt itself: some models reject systemInstruction
        // ("Developer instruction is not enabled for this model")
        contents: [{ role: 'user', parts: [{ text: system + '\n\n' + prompt }] }],
        generationConfig,
      }),
    });
    if (r.status === 404) {
      await chrome.storage.local.remove(['nds_gemini_model', 'nds_gemini_thinking']); // model retired: pick again
      if (!explicitModel && !_retried404) {
        return gemini({ system, prompt, schema, _retried404: true });
      }
    }
    if (!r.ok) {
      const body = await r.text();
      if (r.status === 400 && /think/i.test(body) && i < THINKING.length - 1) continue; // this setting isn't supported
      throw new Error('HTTP ' + r.status + ' ' + body.slice(0, 800));
    }
    if (i !== saved) await chrome.storage.local.set({ nds_gemini_thinking: { ...thinking, [model]: i } });
    const d = await r.json();
    const parts = d && d.candidates && d.candidates[0] && d.candidates[0].content && d.candidates[0].content.parts;
    if (!Array.isArray(parts) || !parts.length) throw new Error('empty Gemini response');
    return parts.filter(p => !p.thought).map(p => p.text || '').join('');
  }
}

// The model in use: the one the settings-page test found fastest, else the newest
// stable Flash-Lite (cheapest tier, has a free quota). Asked from the API, so model
// renames don't need a code change.
async function geminiModel(key) {
  const { nds_gemini_model: saved } = await chrome.storage.local.get('nds_gemini_model');
  if (saved) return saved;
  const [pick] = await geminiCandidates(key);
  if (!pick) throw new Error('no Flash-Lite model available for this key');
  await chrome.storage.local.set({ nds_gemini_model: pick }); // e.g. "models/gemini-3.1-flash-lite"
  return pick;
}

// Text Flash-Lite models this key can use, best guess first.
async function geminiCandidates(key) {
  const r = await fetch(GEMINI + 'models?pageSize=200', { headers: { 'x-goog-api-key': key } });
  if (!r.ok) throw new Error('models HTTP ' + r.status + ' ' + (await r.text()).slice(0, 800));
  const { models = [] } = await r.json();
  const ver = m => parseFloat((m.name.match(/gemini-(\d+(?:\.\d+)?)/) || [0, 0])[1]);
  const unstable = m => (/preview|exp/.test(m.name) ? 1 : 0);
  const plain = m => (/^models\/gemini-[\d.]+-flash-lite(-\d+)?$/.test(m.name) ? 0 : 1); // "gemini-3.1-flash-lite"
  return models
    .filter(m => /flash-lite/.test(m.name) && !/tts|image|live|audio|native|embed/.test(m.name) &&
      (m.supportedGenerationMethods || []).includes('generateContent'))
    .sort((a, b) => plain(a) - plain(b) || unstable(a) - unstable(b) || ver(b) - ver(a))
    .map(m => m.name);
}

// Settings-page test: time one real-sized lookup on each candidate (stable ones first,
// at most 5) and keep the fastest model that answered.
async function geminiBench(msg) {
  const key = await keystore.get('gemini');
  if (!key) throw new Error('no Gemini API key');
  const results = [];
  for (const model of (await geminiCandidates(key)).slice(0, 5)) {
    const t0 = Date.now();
    try {
      const text = await gemini({ ...msg, model });
      results.push({ model, ms: Date.now() - t0, ok: true, text });
    } catch (e) {
      results.push({ model, ms: Date.now() - t0, ok: false, error: String(e).slice(0, 300) });
    }
  }
  const best = results.filter(r => r.ok).sort((a, b) => a.ms - b.ms)[0];
  if (best) await chrome.storage.local.set({ nds_gemini_model: best.model });
  return results;
}

// Translates several lines in one request (one per line); if Google merges or
// splits lines, falls back to one request per line.
async function gtranslateLines(lines, tl) {
  const out = (await gtranslate(lines.join('\n'), tl)).split('\n').map(s => s.trim());
  if (out.length === lines.length) return out;
  const each = [];
  for (const l of lines) each.push((await gtranslate(l, tl)).trim());
  return each;
}

// ---------- backup (learning data → Downloads/NetflixDualSubs) ----------
// Everything you'd hate to lose, except the API keys (a file in Downloads is no place
// for them). Written once a day when something changed, plus from the settings page.
const BACKUP_KEYS = ['nds_saved', 'nds_history', 'nds_ctx', 'nds_settings', 'nds_usage'];
const BACKUP_DIR = 'NetflixDualSubs/';

async function backupData() {
  const data = await chrome.storage.local.get(BACKUP_KEYS);
  return { app: 'netflix-dual-subs', version: 1, at: new Date().toISOString(), data };
}

// Writes backup.json (overwritten each time) and, the first time each month, a dated
// copy too, so a bad day can't wipe out the only good backup. Returns the file count.
// Right after a reinstall the storage is (nearly) empty, and overwriting backup.json and
// the month's copy with that once lost real data. So until a restore (or an explicit
// "back up now" from the settings page), the automatic backup goes to its own file.
async function writeBackup(force) {
  const backup = await backupData();
  const d = backup.data;
  if (!force && !(d.nds_saved || []).length && !(d.nds_history || []).length && !Object.keys(d.nds_ctx || {}).length) return 0;
  const json = JSON.stringify(backup);
  const sig = String(json.length) + ':' + hash(JSON.stringify(d));
  const { nds_backup: last = {}, nds_fresh_install: fresh } = await chrome.storage.local.get(['nds_backup', 'nds_fresh_install']);
  if (!force && last.sig === sig) return 0; // nothing changed since the last backup
  const month = backup.at.slice(0, 7);
  let files;
  if (fresh && !force) files = ['backup-after-reinstall.json'];
  else {
    files = ['backup.json'];
    if (last.month !== month) files.push(`backup-${month}.json`);
  }
  for (const f of files) await download(json, BACKUP_DIR + f);
  await chrome.storage.local.set({ nds_backup: { sig, month: fresh && !force ? last.month : month, at: Date.now() } });
  if (force) await chrome.storage.local.remove('nds_fresh_install');
  return files.length;
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }

// chrome.downloads without the download bubble popping up for a daily background save.
async function download(text, filename) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const url = 'data:application/json;base64,' + btoa(bin);
  try { await chrome.downloads.setUiOptions({ enabled: false }); } catch (e) { /* bubble shows; harmless */ }
  try {
    const id = await chrome.downloads.download({ url, filename, conflictAction: 'overwrite', saveAs: false });
    await new Promise(resolve => {
      const done = d => { if (d.id === id && d.state && d.state.current !== 'in_progress') { chrome.downloads.onChanged.removeListener(done); resolve(); } };
      chrome.downloads.onChanged.addListener(done);
      setTimeout(resolve, 10000);
    });
    try { await chrome.downloads.erase({ id }); } catch (e) { /* keep it in the list then */ } // keeps Chrome's download list clean; the file stays
  } finally {
    try { await chrome.downloads.setUiOptions({ enabled: true }); } catch (e) { /* ignore */ }
  }
}

chrome.alarms.get('nds-backup').then(a => { if (!a) chrome.alarms.create('nds-backup', { periodInMinutes: 24 * 60, delayInMinutes: 1 }); });
chrome.alarms.onAlarm.addListener(a => { if (a.name === 'nds-backup') writeBackup(false).catch(e => console.warn('[NDS] backup', e)); });

// Restore merges into what's there: saved words / history by their scene, AI answers by key.
async function restoreBackup(backup) {
  if (!backup || backup.app !== 'netflix-dual-subs' || !backup.data) throw new Error('not a Netflix Dual Subs backup');
  const cur = await chrome.storage.local.get(BACKUP_KEYS);
  const b = backup.data;
  const sceneKey = s => `${s.head}|${s.movieId}|${s.time}`;
  const mergeList = (a = [], c = []) => {
    const seen = new Set(a.map(sceneKey));
    return [...a, ...c.filter(s => !seen.has(sceneKey(s)))].sort((x, y) => (y.at || 0) - (x.at || 0));
  };
  const out = {
    nds_saved: mergeList(cur.nds_saved, b.nds_saved),
    nds_history: mergeList(cur.nds_history, b.nds_history),
    nds_ctx: { ...(b.nds_ctx || {}), ...(cur.nds_ctx || {}) },
    nds_settings: { ...(b.nds_settings || {}), ...(cur.nds_settings || {}) },
  };
  if (!cur.nds_usage && b.nds_usage) out.nds_usage = b.nds_usage;
  await chrome.storage.local.set(out);
  await chrome.storage.local.remove('nds_fresh_install'); // the automatic backup may write backup.json again
  return { saved: out.nds_saved.length, history: out.nds_history.length, ctx: Object.keys(out.nds_ctx).length };
}
