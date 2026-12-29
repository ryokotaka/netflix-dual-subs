// Main UI: dual subtitles (English + literal Japanese), transcript panel,
// external .srt/.vtt loader + timing offset, hover dictionary, AI explanations, review quiz.
// Supports Netflix, YouTube, and Amazon Prime Video.
(() => {
  'use strict';
  const N = self.NDS;
  const SITE = N.detectSite(location.href);
  if (SITE === 'unknown') return;

  // Tear down any previous instance (e.g. after extension reload + auto-reinject) so only one UI & timer loop exist.
  const instanceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  document.dispatchEvent(new CustomEvent('nds:teardown', { detail: { by: instanceId } }));
  document.querySelectorAll('#nds-root').forEach(el => el.remove());

  let destroyed = false;
  let orphanedShown = false;
  let mainTickId = null;
  let domModeObs = null;
  const isReloaded = e => destroyed || !alive() || N.isReloadedError(e);
  const warnErr = (tag, e) => {
    if (isReloaded(e)) { teardownInstance(false); return; }
    console.warn(tag, e);
  };

  // The learner's language (settings.lang): subtitles are translated into it, the AI
  // explains in it, and the UI is Japanese for Japanese and English for everyone else.
  const lang = () => N.langCode(S.settings.lang);
  const isJa = () => lang() === 'ja';
  const L = (ja, en) => (isJa() ? ja : en);

  const S = {
    tracksByMovie: {},
    lastTracksMovie: null,
    ytTimedtextByMovie: {}, // movieId -> [{ lang, kind, tlang, body }]
    ytTlangCues: null,      // YouTube tlang=<lang> fallback cues
    ytTriggerSent: {},      // movieId -> boolean
    primeMeta: { movieId: '', title: '' },
    primeSubBodies: [],     // [{ url, text }]
    movieId: null,
    cues: [],               // { rawStart, rawEnd, start, end, en, ja, jaNf, jaLit, jaMt }
    jaSource: 'none',       // 'official' | 'literal' | 'machine' | 'none'
    hasOfficialJa: false,
    extSub: null,           // { name, text } when loaded from external .srt/.vtt/.zip or 1-click fetch
    subCandidates: [],      // top English subtitle releases from 1-click search
    subCandidateIdx: -1,
    subResolved: null,      // { imdbId, title, year, type }
    extQueryTouched: false,
    searchingSubs: false,
    offsetMs: 0,
    repeat: -1, repeatAt: 0, hold: null, // R loop / line held after a jump
    hist: [], playUntil: 0, // looked-up words / end of a listening-quiz clip
    googleFailedAt: 0,
    aiLiteralFailedAt: 0,
    source: 'none',         // 'track' | 'external' | 'dom'
    idx: -1,
    pausedAt: -1,
    hoverPaused: false,
    dict: null,
    translator: null,
    translating: false,
    status: '',
    saved: [],
    showEn: true,           // session-only: always starts ON on every fresh page/video load
    settings: {
      lang: 'ja',
      quizPool: 'saved',
      shrinkVideo: false,
      subSize: '1',
      subPos: '9',
      subBackdrop: 'semi',  // 'none' | 'semi' | 'opaque' (default semi for readability over bright frames)
      subBackdropV2: true,
      hideSdh: true,
      showJa: true,
      jaBlur: true,
      jaBottom: true,
      jaMode: 'literal',    // 'literal' | 'machine' | 'official'
      jaOfficial: false,    // legacy compat flag
      hideNetflix: true,    // hides native captions on Netflix / Prime Video
      hideYoutube: true,    // hides native captions on YouTube (separate so old Netflix hideNetflix:false never leaks)
      autoPause: false,
      hoverPause: true,
      panel: true,
    },
  };

  // ---------- storage & messaging ----------
  const alive = () => { try { return !destroyed && !!chrome.runtime.id; } catch (e) { return false; } };
  const orphaned = () => {
    teardownInstance(false);
    const msg = L('拡張機能が更新されました。ページを再読み込みしてください', 'The extension was updated. Reload the page.');
    try { setStatus(msg); } catch (e) { /* root not ready */ }
    if (!orphanedShown) {
      orphanedShown = true;
      try { flash(msg); } catch (e) { /* root not ready */ }
    }
    return false;
  };
  const saveSettings = () => alive() ? chrome.storage.local.set({ nds_settings: S.settings }) : orphaned();
  const saveSaved = () => { refreshSavedWords(); return alive() ? chrome.storage.local.set({ nds_saved: S.saved }) : orphaned(); };
  const sendBg = msg => !alive() ? Promise.reject(new Error('extension reloaded')) : new Promise((res, rej) => {
    try {
      chrome.runtime.sendMessage(msg, r => {
        if (chrome.runtime.lastError) return rej(new Error(chrome.runtime.lastError.message));
        res(r);
      });
    } catch (e) { rej(e); }
  });

  fetch(chrome.runtime.getURL('dict.json')).then(r => r.json()).then(d => { S.dict = d; }).catch(() => {});

  // Fetch inside the page's MAIN world (preserves YouTube/Prime same-origin cookies)
  let pageFetchSeq = 0;
  const pageFetchPending = new Map();
  const onPageFetchMsg = ev => {
    if (ev.source !== window || !ev.data || ev.data.__nds !== 'page_fetch_res') return;
    const p = pageFetchPending.get(ev.data.reqId);
    if (!p) return;
    pageFetchPending.delete(ev.data.reqId);
    if (ev.data.ok) p.res(ev.data.text); else p.rej(new Error(ev.data.error || 'page fetch failed'));
  };
  window.addEventListener('message', onPageFetchMsg);
  function pageFetch(url) {
    return new Promise((res, rej) => {
      const reqId = ++pageFetchSeq;
      const timer = setTimeout(() => { pageFetchPending.delete(reqId); rej(new Error('page fetch timeout')); }, 10000);
      pageFetchPending.set(reqId, {
        res: t => { clearTimeout(timer); res(t); },
        rej: e => { clearTimeout(timer); rej(e); },
      });
      window.postMessage({ __nds: 'page_fetch', reqId, url }, '*');
    });
  }
  const fetchText = url => sendBg({ type: 'fetchText', url }).then(r => (r && r.ok ? r.text : Promise.reject(new Error(r ? r.error : 'no response'))));
  async function fetchSubUrl(url) {
    if (SITE === 'youtube') {
      try {
        const text = await pageFetch(url);
        if (text && text.trim()) return text;
      } catch (e) { /* fall back to background fetch */ }
    }
    return fetchText(url);
  }

  // ---------- helpers ----------
  const $ = (sel, el = document) => el.querySelector(sel);
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const fmtOffset = ms => (ms >= 0 ? '+' : '') + (ms / 1000).toFixed(1) + 's';

  function video() {
    if (SITE === 'netflix') return $('video');
    if (SITE === 'youtube') return $('video.html5-main-video') || $('#movie_player video') || $('video');
    if (SITE === 'prime') {
      const sels = [
        '#dv-web-player.dv-player-fullscreen video',
        '.atvwebplayersdk-video-surface video',
        '.webPlayerSDKContainer video',
        '.rendererContainer video',
        'video',
      ];
      for (const sel of sels) {
        let best = null, bestArea = -1;
        for (const v of document.querySelectorAll(sel)) {
          if (v.closest('.dv-dp-node-trailer')) continue;
          const r = v.getBoundingClientRect();
          const area = r.width * r.height;
          if (area > bestArea && (v.currentSrc || v.readyState > 0 || area > 40000)) {
            best = v; bestArea = area;
          }
        }
        if (best) return best;
      }
    }
    return $('video');
  }

  const nowMs = () => { const v = video(); return v ? v.currentTime * 1000 : 0; };

  function isPrimePlayerActive() {
    const activeContainer = document.querySelector(
      '#dv-web-player.dv-player-fullscreen, .dv-player-fullscreen, .atvwebplayersdk-player-container, .atvwebplayersdk-overlays-container, .atvwebplayersdk-video-surface'
    );
    if (activeContainer) {
      const r = activeContainer.getBoundingClientRect();
      if (r.width > 300 && r.height > 160) return true;
    }
    // Fallback for Prime Video detail/watch pages where player mounts inside webPlayerSDKContainer
    const isVideoUrl = location.hostname.includes('primevideo.com') || /\/gp\/video\/|\/detail\//i.test(location.pathname);
    if (isVideoUrl) {
      const v = video();
      if (v && !v.closest('.dv-dp-node-trailer')) {
        const r = v.getBoundingClientRect();
        if (r.width > 300 && r.height > 160 && (v.currentSrc || v.readyState > 0)) return true;
      }
    }
    return false;
  }

  let lastPrimePath = location.pathname;
  function watchId() {
    if (SITE === 'netflix') {
      const m = location.pathname.match(/\/watch\/(\d+)/);
      return m ? m[1] : null;
    }
    if (SITE === 'youtube') {
      const vid = N.extractYoutubeId(location.href);
      return vid ? 'yt:' + vid : null;
    }
    if (SITE === 'prime') {
      if (location.pathname !== lastPrimePath) {
        lastPrimePath = location.pathname;
        S.primeMeta = { movieId: '', title: '' };
      }
      if (!isPrimePlayerActive()) return null;
      const pid = N.extractPrimeId(location.href);
      if (pid) return 'pv:' + pid;
      if (S.primeMeta.movieId) return S.primeMeta.movieId;
      const t = readTitle();
      return t ? 'pv:' + N.fnv1a(t) : 'pv:player';
    }
    return null;
  }

  function readTitle() {
    if (SITE === 'netflix') {
      const el = document.querySelector('[data-uia="video-title"]');
      return el ? el.innerText.replace(/\s*\n\s*/g, ' ').trim() : '';
    }
    if (SITE === 'youtube') {
      const el = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.ytd-video-primary-info-renderer, #title h1');
      return (el && el.textContent.trim()) || document.title.replace(/\s*-\s*YouTube\s*$/, '').trim();
    }
    if (SITE === 'prime') {
      const main = document.querySelector('.atvwebplayersdk-title-text');
      const sub = document.querySelector('.atvwebplayersdk-subtitle-text');
      const combined = [main && main.textContent.trim(), sub && sub.textContent.trim()].filter(Boolean).join(' - ');
      if (combined) return combined;
      if (S.primeMeta.title) return S.primeMeta.title;
      return document.title.replace(/\s*[-|:]\s*(?:Amazon\.co\.jp|Prime Video|Amazon).*$/i, '').trim();
    }
    return '';
  }

  function seek(ms) {
    const target = Math.max(0, Math.round(ms));
    window.postMessage({ __nds: 'seek', ms: target }, '*');
    if (SITE !== 'netflix') {
      const v = video();
      if (v) v.currentTime = target / 1000;
    }
  }

  // ---------- UI ----------
  const t2 = (ja, en) => `data-ja="${esc(ja)}" data-en="${esc(en)}"`;
  const tr = (ja, en) => `<span ${t2(ja, en)}>${esc(ja)}</span>`;
  const tt = (ja, en) => `data-tja="${esc(ja)}" data-ten="${esc(en)}"`;
  const langOptions = Object.entries(N.LANGS).map(([k, [nat, eng]]) => `<option value="${k}">${esc(nat)}${k === 'ja' ? '' : ` (${esc(eng)})`}</option>`).join('');
  const root = document.createElement('div');
  root.id = 'nds-root';
  if (SITE === 'prime') root.classList.add('nds-prime');
  root.innerHTML = `
    <div id="nds-sub"><div class="nds-sub-box"><div class="nds-en"></div><div class="nds-ja"></div></div></div>
    <div id="nds-panel">
      <div class="nds-head">
        <button data-tab="subs" class="on">${tr('字幕', 'Lines')}</button>
        <button data-tab="saved">${tr('保存', 'Saved')}</button>
        <button data-tab="quiz">${tr('復習', 'Review')}<span class="nds-due"></span></button>
        <button data-tab="hist">${tr('履歴', 'History')}</button>
        <span class="nds-sp"></span>
        <button class="nds-en-btn" aria-pressed="true" ${tt('英語字幕 表示/非表示 (E)', 'Toggle English subtitles (E)')}>EN</button>
        <button class="nds-extbtn" ${tt('外部字幕・タイミング調整', 'External subtitles & offset')}>📄</button>
        <button class="nds-gear" ${tt('設定', 'Settings')}>⚙</button>
        <button class="nds-close" ${tt('パネルを閉じる', 'Close the panel')}>✕</button>
      </div>
      <div class="nds-ext" hidden>
        <div class="nds-ext-searchbox">
          <input class="nds-ext-q" type="text" placeholder="作品名 (例: The Intern / マイ・インターン)" data-pja="作品名 (例: The Intern / マイ・インターン)" data-pen="Movie or show (e.g. The Intern / Title S01E01)">
          <button class="nds-ext-fetch">${tr('⚡ 英語字幕をワンクリック取得', '⚡ Fetch English subtitles (1-click)')}</button>
          <div class="nds-ext-msg" hidden></div>
        </div>
        <div class="nds-cands" hidden>
          <div class="nds-cands-h">${tr('別の英語字幕バージョンに切替（ずれがある時）：', 'Switch English subtitle version (if out of sync):')}</div>
          <div class="nds-cand-list"></div>
        </div>
        <div class="nds-ext-file" hidden>
          <span class="nds-ext-name"></span>
          <button class="nds-ext-btn nds-ext-clear" ${tt('外部字幕を解除', 'Clear external subtitles')}>✕</button>
        </div>
        <div class="nds-ext-row">
          <span class="nds-cl">${tr('ずれ調整', 'Offset')}</span>
          <button class="nds-ext-btn nds-off" data-d="-500">-0.5s</button>
          <button class="nds-ext-btn nds-off" data-d="-100">-0.1s</button>
          <button class="nds-ext-btn nds-ext-off" ${tt('0.0sにリセット', 'Reset offset to 0.0s')}>+0.0s</button>
          <button class="nds-ext-btn nds-off" data-d="100">+0.1s</button>
          <button class="nds-ext-btn nds-off" data-d="500">+0.5s</button>
        </div>
        <div class="nds-ext-row">
          <button class="nds-ext-btn nds-ext-cover">${tr('⬛ 焼込み字幕カバー', '⬛ Opaque backdrop')}</button>
        </div>
        <details class="nds-ext-manual">
          <summary>${tr('手動で .srt / .vtt / .zip を読み込む', 'Manual .srt / .vtt / .zip upload')}</summary>
          <div class="nds-ext-manual-body">
            <div class="nds-ext-drop">${tr('📂 .srt / .vtt / .zip をクリックで選択 または ドロップ', '📂 Click or drop an .srt / .vtt / .zip file')}</div>
            <input class="nds-ext-input" type="file" accept=".srt,.vtt,.ttml,.ttml2,.dfxp,.xml,.zip,.gz,.txt" hidden>
            <div class="nds-ext-row">
              <button class="nds-ext-btn nds-ext-search">${tr('🔍 OpenSubtitlesをブラウザで開く', '🔍 Open OpenSubtitles in tab')}</button>
            </div>
          </div>
        </details>
      </div>
      <div class="nds-settings" hidden>
        <label>${tr('訳す言語', 'Your language')} <select data-k="lang">${langOptions}</select></label>
        <label>${tr('日本語訳モード', 'Translation mode')}
          <select data-k="jaMode">
            <option value="literal" ${t2('直訳（AI優先・自動フォールバック）', 'Literal (AI if key set, else fast MT)')}>直訳（AI優先・自動フォールバック）</option>
            <option value="machine" ${t2('機械翻訳（無料・高速）', 'Machine translation (free, fast)')}>機械翻訳（無料・高速）</option>
            <option value="official" ${t2('公式字幕（意訳・省略あり）', 'Official subtitles (looser)')}>公式字幕（意訳・省略あり）</option>
          </select>
        </label>
        <label><input type="checkbox" data-k="hideSdh"> ${tr('効果音・話者名・歌詞を隠す（[laughs] など）', 'Hide sound effects, speaker names and lyrics ([laughs] etc.)')}</label>
        <label><input type="checkbox" data-k="showEn"> ${tr('英語字幕を表示 (E)', 'Show English subtitles (E)')}</label>
        <label><input type="checkbox" data-k="showJa"> ${tr('日本語訳を表示', 'Show the translation')}</label>
        <label><input type="checkbox" data-k="jaBlur"> ${tr('右の日本語をぼかす（カーソルを合わせると表示）', 'Blur the translation in the panel (hover to see it)')}</label>
        <label><input type="checkbox" data-k="jaBottom"> ${tr('動画の下の字幕にも日本語を出す', 'Show the translation under the video too')}</label>
        <label><input type="checkbox" data-k="${SITE === 'youtube' ? 'hideYoutube' : 'hideNetflix'}"> ${tr('元のプレイヤー字幕を隠す', 'Hide native player subtitles')}</label>
        <label>${tr('字幕の背景', 'Subtitle backdrop')}
          <select data-k="subBackdrop">
            <option value="none" ${t2('なし（影のみ）', 'None (shadow only)')}>なし（影のみ）</option>
            <option value="semi" ${t2('半透明ブラック', 'Semi-transparent dark')}>半透明ブラック</option>
            <option value="opaque" ${t2('不透明ブラック（焼込み字幕を隠す）', 'Opaque black (covers burned-in subs)')}>不透明ブラック（焼込み字幕を隠す）</option>
          </select>
        </label>
        <label>${tr('字幕の大きさ', 'Subtitle size')} <select data-k="subSize"><option value="0.8" ${t2('小', 'Small')}>小</option><option value="1" ${t2('中', 'Medium')}>中</option><option value="1.25" ${t2('大', 'Large')}>大</option><option value="1.5" ${t2('特大', 'Extra large')}>特大</option></select></label>
        <label>${tr('字幕の位置（縦）', 'Vertical position')}
          <span class="nds-pos-row">
            <input type="range" min="0" max="45" step="1" data-k="subPos">
            <span class="nds-pos-val">9%</span>
          </span>
        </label>
        <label><input type="checkbox" data-k="autoPause"> ${tr('1文ごとに自動一時停止 (Q)', 'Pause after each line (Q)')}</label>
        <label><input type="checkbox" data-k="hoverPause"> ${tr('カーソルで一時停止（字幕の単語・右のパネル）', 'Pause while the cursor is on a word or the panel')}</label>
        ${SITE === 'netflix' ? `<label><input type="checkbox" data-k="shrinkVideo"> ${tr('パネルを開いている間は動画を左に縮める', 'Shrink the video beside the open panel')}</label>` : ''}
        <div class="nds-gk">${tr('AI（直訳・単語解説）：', 'AI (literal & explanations): ')}<span class="nds-gstate"></span> <button class="nds-gset">${tr('APIキーを設定', 'Set an API key')}</button></div>
        <div class="nds-keys">${tr('E 英語表示/非表示 ／ 、前の文 ／ 。もう一度 ／ ・次の文 ／ R リピート ／ J 日本語 ／ Q 自動停止 ／ P パネル ／ [ ] 字幕ずれ±0.1s',
          'E toggle EN / , prev / . again / / next / R repeat / J show translation / Q auto-pause / P panel / [ ] offset ±0.1s')}</div>
      </div>
      <div class="nds-status"></div>
      <div class="nds-list"></div>
      <div class="nds-saved" hidden></div>
      <div class="nds-quiz" hidden></div>
      <div class="nds-hist" hidden></div>
    </div>
    <button id="nds-en-pill" aria-pressed="true" ${tt('英語字幕 表示/非表示 (E)', 'Toggle English subtitles (E)')}>EN</button>
    <button id="nds-open" ${tt('字幕パネル (P)', 'Subtitle panel (P)')}>${tr('字', 'Aa')}</button>
    <div id="nds-pop" hidden></div>
    <div id="nds-drop-overlay">${tr('📂 字幕ファイル (.srt / .vtt / .zip) をドロップして読み込み', '📂 Drop a subtitle file (.srt / .vtt / .zip) to load')}</div>`;

  const subWrap = $('#nds-sub', root);
  const subEn = $('.nds-en', root), subJa = $('.nds-ja', root), panel = $('#nds-panel', root);
  const list = $('.nds-list', root), savedBox = $('.nds-saved', root), quizBox = $('.nds-quiz', root), histBox = $('.nds-hist', root), pop = $('#nds-pop', root);
  const statusEl = $('.nds-status', root), settingsBox = $('.nds-settings', root), extBox = $('.nds-ext', root);
  const extQueryInput = $('.nds-ext-q', root), extFetchBtn = $('.nds-ext-fetch', root), extMsgEl = $('.nds-ext-msg', root);
  const candsWrap = $('.nds-cands', root), candListEl = $('.nds-cand-list', root);
  const extFileInput = $('.nds-ext-input', root), extDrop = $('.nds-ext-drop', root), extFileRow = $('.nds-ext-file', root);
  const extNameEl = $('.nds-ext-name', root), extOffEl = $('.nds-ext-off', root), extCoverBtn = $('.nds-ext-cover', root);
  const enBtn = $('.nds-en-btn', root), enPill = $('#nds-en-pill', root), openBtn = $('#nds-open', root);
  const posValEl = $('.nds-pos-val', root);

  function applyUiLang() {
    const k = isJa() ? 'ja' : 'en';
    root.querySelectorAll('[data-ja]').forEach(e => { e.textContent = e.dataset[k]; });
    root.querySelectorAll('[data-tja]').forEach(e => { e.title = isJa() ? e.dataset.tja : e.dataset.ten; });
    root.querySelectorAll('[data-pja]').forEach(e => { e.placeholder = isJa() ? e.dataset.pja : e.dataset.pen; });
    root.lang = k;
    setAi(S.ai);
    syncEnButtons();
  }

  function syncEnButtons() {
    const enOn = S.showEn !== false;
    const tip = enOn
      ? L('英語字幕を隠す — 日本語から予測 (E)', 'Hide English subtitles (E)')
      : L('英語字幕を表示 (E)', 'Show English subtitles (E)');
    enPill.textContent = enOn ? 'EN' : 'EN OFF';
    enBtn.textContent = 'EN';
    for (const btn of [enBtn, enPill]) {
      btn.classList.toggle('off', !enOn);
      btn.setAttribute('aria-pressed', String(enOn));
      btn.title = tip;
    }
  }

  function mount() {
    const host = document.fullscreenElement || document.body;
    if (host && root.parentNode !== host) host.appendChild(root);
  }
  const onFullscreenChange = () => { mount(); syncSubViewport(); };
  document.addEventListener('fullscreenchange', onFullscreenChange);

  let ytControlsObs = null, ytResizeObs = null, ytControlsTarget = null;
  function watchYouTubeControls() {
    if (SITE !== 'youtube') return;
    const mp = document.getElementById('movie_player');
    if (!mp || mp === ytControlsTarget) return;
    if (ytControlsObs) ytControlsObs.disconnect();
    if (ytResizeObs) ytResizeObs.disconnect();
    ytControlsTarget = mp;
    ytControlsObs = new MutationObserver(() => syncSubViewport());
    ytControlsObs.observe(mp, { attributes: true, attributeFilter: ['class'] });
    if (typeof ResizeObserver === 'function') {
      ytResizeObs = new ResizeObserver(() => syncSubViewport());
      ytResizeObs.observe(mp);
    }
  }

  function resetFloatingBtns() {
    openBtn.style.top = ''; openBtn.style.right = ''; openBtn.style.display = '';
    enPill.style.top = ''; enPill.style.right = ''; enPill.style.display = '';
    root.classList.remove('nds-yt-idle');
  }

  function syncSubViewport() {
    const v = video();
    const fs = !!document.fullscreenElement;
    root.classList.toggle('nds-yt-inline', SITE === 'youtube' && !fs);
    if (SITE === 'youtube') watchYouTubeControls();

    const mp = SITE === 'youtube' ? document.getElementById('movie_player') : null;
    const ytAutohide = !!(mp && mp.classList.contains('ytp-autohide'));
    const ytControlsUp = !!(mp && !ytAutohide);
    const ytChromeEl = ytControlsUp ? mp.querySelector('.ytp-chrome-bottom') : null;
    const ytChromeH = ytChromeEl ? Math.round(ytChromeEl.getBoundingClientRect().height) : 0;
    const ytMinBottom = ytControlsUp ? Math.max(72, ytChromeH + 14) : 14;

    if (!v || SITE === 'netflix' || fs) {
      subWrap.style.left = '';
      subWrap.style.right = '';
      subWrap.style.display = '';
      if (SITE === 'youtube' && fs && ytControlsUp) {
        const pct = Math.max(0, Math.min(45, Number(S.settings.subPos) || 9));
        subWrap.style.bottom = Math.max(ytMinBottom, Math.round(window.innerHeight * pct / 100)) + 'px';
      } else {
        subWrap.style.bottom = '';
      }
      resetFloatingBtns();
      if (SITE === 'youtube' && fs) root.classList.toggle('nds-yt-idle', ytAutohide);
      return;
    }

    const anchorEl = mp || v;
    const r = anchorEl.getBoundingClientRect();
    const coversViewport = r.width >= window.innerWidth * 0.88 && r.height >= window.innerHeight * 0.85;
    if (coversViewport) {
      subWrap.style.left = '';
      subWrap.style.right = '';
      subWrap.style.display = '';
      if (SITE === 'youtube' && ytControlsUp) {
        const pct = Math.max(0, Math.min(45, Number(S.settings.subPos) || 9));
        subWrap.style.bottom = Math.max(ytMinBottom, Math.round(window.innerHeight * pct / 100)) + 'px';
      } else {
        subWrap.style.bottom = '';
      }
      resetFloatingBtns();
      if (SITE === 'youtube') root.classList.toggle('nds-yt-idle', ytAutohide);
      return;
    }

    const offscreen = r.width < 120 || r.height < 80 || r.bottom < 40 || r.top > window.innerHeight - 40;
    if (offscreen) {
      subWrap.style.display = 'none';
      if (SITE === 'youtube') {
        openBtn.style.display = 'none';
        enPill.style.display = 'none';
      }
      return;
    }

    const panelRight = S.settings.panel ? 280 : 0;
    const pct = Math.max(0, Math.min(45, Number(S.settings.subPos) || 9));
    const liftFromVideoBottom = SITE === 'youtube'
      ? Math.max(ytMinBottom, Math.round(r.height * pct / 100))
      : Math.round(r.height * pct / 100);
    subWrap.style.display = '';
    subWrap.style.left = Math.max(0, Math.round(r.left)) + 'px';
    subWrap.style.right = Math.max(panelRight, Math.round(window.innerWidth - r.right)) + 'px';
    subWrap.style.bottom = Math.max(8, Math.round(window.innerHeight - r.bottom + liftFromVideoBottom)) + 'px';

    // On YouTube non-fullscreen watch pages, anchor floating [EN] and [字] inside the video
    // player's top-right corner so they never overlap YouTube's right-hand recommendations rail.
    if (SITE === 'youtube') {
      const topY = Math.max(60, Math.round(r.top + 12));
      const rightFromEdge = Math.max(12, Math.round(window.innerWidth - r.right + 12));
      openBtn.style.display = '';
      enPill.style.display = '';
      openBtn.style.top = topY + 'px';
      openBtn.style.right = rightFromEdge + 'px';
      enPill.style.top = topY + 'px';
      enPill.style.right = (rightFromEdge + 42) + 'px';
      root.classList.toggle('nds-yt-idle', ytAutohide);
    } else {
      resetFloatingBtns();
    }
  }
  window.addEventListener('resize', syncSubViewport, { passive: true });
  window.addEventListener('scroll', syncSubViewport, { passive: true });

  function applySettings() {
    const hasCues = (S.source === 'track' || S.source === 'external') && S.cues.length > 0;
    const enOn = S.showEn !== false;
    const ytActive = SITE === 'youtube' && !!watchId();
    const wantHide = SITE === 'youtube' ? S.settings.hideYoutube !== false : !!S.settings.hideNetflix;
    const ytOffscreenHide = ytActive && wantHide;
    const hardHide = wantHide && hasCues;
    const domHide = wantHide && !hasCues && (S.source === 'dom' || (SITE === 'youtube' && !!S.ytTriggerSent[S.movieId]));
    document.documentElement.classList.toggle('nds-yt-hide-native', ytOffscreenHide);
    document.documentElement.classList.toggle('nds-hide-nf', hardHide);
    document.documentElement.classList.toggle('nds-hide-nf-dom', domHide);
    if ((hardHide || domHide) && SITE === 'prime') {
      const v = video();
      if (v && v.textTracks) {
        for (const t of v.textTracks) {
          if (t.mode === 'showing') t.mode = 'hidden';
        }
      }
    }
    root.classList.toggle('nds-noen', !enOn);
    root.classList.toggle('nds-noja', !S.settings.showJa);
    root.classList.toggle('nds-ja-bottom', !!S.settings.jaBottom);
    root.classList.toggle('nds-ja-blur', !!S.settings.jaBlur);
    root.classList.toggle('nds-panel-on', !!S.settings.panel);
    root.classList.toggle('nds-bg-semi', S.settings.subBackdrop === 'semi');
    root.classList.toggle('nds-bg-opaque', S.settings.subBackdrop === 'opaque');
    extCoverBtn.classList.toggle('on', S.settings.subBackdrop === 'opaque');
    syncEnButtons();
    if (enOn) list.querySelectorAll('.nds-row.nds-peek').forEach(r => r.classList.remove('nds-peek'));
    else if (popAnchor && subEn.contains(popAnchor)) hidePop();
    // opt-in: shrink Netflix video into the space beside the panel
    document.documentElement.classList.toggle('nds-panel-open', !!(SITE === 'netflix' && S.settings.panel && S.settings.shrinkVideo));
    root.style.setProperty('--nds-sub-scale', S.settings.subSize);
    root.style.setProperty('--nds-sub-bottom', S.settings.subPos + 'vh');
    posValEl.textContent = S.settings.subPos + '%';
    settingsBox.querySelectorAll('[data-k]').forEach(i => {
      const k = i.dataset.k;
      if (k === 'showEn') { i.checked = enOn; return; }
      if (i.type === 'checkbox') i.checked = !!S.settings[k]; else i.value = S.settings[k];
    });
    syncSubViewport();
  }

  settingsBox.addEventListener('input', e => {
    if (e.target.dataset.k === 'subPos') {
      S.settings.subPos = e.target.value;
      root.style.setProperty('--nds-sub-bottom', S.settings.subPos + 'vh');
      posValEl.textContent = S.settings.subPos + '%';
      syncSubViewport();
    }
  });
  settingsBox.addEventListener('change', e => {
    const k = e.target.dataset.k; if (!k) return;
    if (k === 'showEn') { toggleEn(e.target.checked); return; }
    S.settings[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (k === 'subBackdrop') S.settings.subBackdropV2 = true;
    if (k === 'jaMode') S.settings.jaOfficial = S.settings.jaMode === 'official';
    saveSettings(); applySettings();
    if (k === 'jaMode') applyJaMode();
    if (k === 'hideSdh') {
      if (S.source === 'external' && S.extSub) loadExternalText(S.extSub.name, S.extSub.text, S.offsetMs, false);
      else S.movieId = null; // rebuild lines on next tick
    }
    if (k === 'lang') onLangChange();
  });

  function onLangChange() {
    applyUiLang();
    S.translator = null; lmBase = null; lmState = 'unknown'; ctxCache.clear(); defCache.clear();
    if (S.source === 'external' && S.extSub) {
      S.cues.forEach(c => { c.ja = ''; c.jaLit = ''; c.jaMt = ''; });
      applyJaMode();
    } else {
      S.movieId = null;
    }
    if (!savedBox.hidden) renderSaved();
    if (!quizBox.hidden) nextQuiz();
    if (!histBox.hidden) renderHistory();
  }

  // The AI keys are entered on the extension's options page and never come into this
  // page: background.js holds them (keystore.js).
  const setAi = ai => {
    const prev = S.ai;
    S.ai = ai || '';
    $('.nds-gstate', root).textContent = {
      claude: 'Claude Haiku',
      gemini: L('Gemini（無料枠）', 'Gemini (free tier)'),
      '': L('未設定（無料機械翻訳＋内蔵AI）', 'None (free MT + built-in AI)'),
    }[S.ai];
    ctxCache.clear();
    if (prev !== S.ai && S.cues.length && S.settings.jaMode === 'literal') applyJaMode();
  };
  $('.nds-gset', root).onclick = () => (alive() ? chrome.runtime.sendMessage({ type: 'openOptions' }) : orphaned());
  const onStorageChange = ch => { if (ch.nds_ai) setAi(ch.nds_ai.newValue); };
  chrome.storage.onChanged.addListener(onStorageChange);
  enBtn.onclick = () => toggleEn();
  enPill.onclick = () => toggleEn();
  $('.nds-extbtn', root).onclick = () => { extBox.hidden = !extBox.hidden; if (!extBox.hidden) syncExtQueryInput(false); };
  $('.nds-gear', root).onclick = () => { settingsBox.hidden = !settingsBox.hidden; };
  $('.nds-close', root).onclick = () => togglePanel(false);
  openBtn.onclick = () => togglePanel(true);
  function toggleEn(on) {
    const next = on === undefined ? !S.showEn : !!on;
    S.showEn = next;
    applySettings();
    renderSub();
    flash(next
      ? L('英語字幕 ON (E)', 'English subtitles: ON (E)')
      : L('英語字幕 OFF — 予測モード (E)', 'English subtitles: OFF (E)'));
  }
  function togglePanel(on) {
    S.settings.panel = on === undefined ? !S.settings.panel : on; saveSettings(); applySettings();
    if (S.settings.panel) scrollToActive(true);
  }
  panel.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
    panel.querySelectorAll('[data-tab]').forEach(x => x.classList.toggle('on', x === b));
    list.hidden = b.dataset.tab !== 'subs';
    savedBox.hidden = b.dataset.tab !== 'saved';
    quizBox.hidden = b.dataset.tab !== 'quiz';
    histBox.hidden = b.dataset.tab !== 'hist';
    if (quizBox.hidden) { S.playUntil = 0; root.classList.remove('nds-listening'); }
    if (!savedBox.hidden) renderSaved();
    if (!quizBox.hidden) nextQuiz();
    if (!histBox.hidden) renderHistory();
  });
  // Prevent toolbar buttons from stealing keyboard focus (so Space still controls video play/pause)
  for (const b of [enBtn, enPill, openBtn, $('.nds-extbtn', root), $('.nds-gear', root), $('.nds-close', root)]) {
    if (!b) continue;
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('pointerdown', e => e.preventDefault());
  }
  // stop player from treating clicks/pointer events inside our UI as player input
  for (const ev of ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'dblclick', 'wheel']) {
    panel.addEventListener(ev, e => e.stopPropagation());
    pop.addEventListener(ev, e => e.stopPropagation());
    subWrap.addEventListener(ev, e => e.stopPropagation());
    enPill.addEventListener(ev, e => e.stopPropagation());
    openBtn.addEventListener(ev, e => e.stopPropagation());
  }

  function setStatus(s) { S.status = s; statusEl.textContent = s; statusEl.hidden = !s; }

  // ---------- external subtitle loader (1-click fetch, candidate switcher, .srt/.vtt/.zip) ----------
  function syncExtQueryInput(force) {
    if (!force && S.extQueryTouched) return;
    const raw = S.title || readTitle();
    if (!raw) return;
    const parsed = N.parseTitleQuery(raw);
    if (parsed.displayQuery && extQueryInput.value !== parsed.displayQuery) {
      extQueryInput.value = parsed.displayQuery;
    }
  }

  function setExtMsg(text, kind = '') {
    extMsgEl.textContent = text || '';
    extMsgEl.className = 'nds-ext-msg' + (kind ? ' ' + kind : '');
    extMsgEl.hidden = !text;
  }

  function renderCandidates() {
    if (!S.subCandidates.length) {
      candsWrap.hidden = true;
      candListEl.innerHTML = '';
      return;
    }
    candsWrap.hidden = false;
    candListEl.innerHTML = S.subCandidates.map((c, idx) =>
      `<button class="nds-cand${idx === S.subCandidateIdx ? ' on' : ''}" data-idx="${idx}" title="${esc(c.fileName || c.label)}">` +
      `<span>${idx === S.subCandidateIdx ? '●' : '○'}</span>` +
      `<span class="nds-cand-lbl">${esc(c.label)}</span></button>`
    ).join('');
  }

  function updateExtUi() {
    extOffEl.textContent = fmtOffset(S.offsetMs);
    if (S.extSub) {
      extFileRow.hidden = false;
      extNameEl.textContent = `${S.extSub.name} (${S.cues.length})`;
      extNameEl.title = S.extSub.name;
    } else {
      extFileRow.hidden = true;
      extNameEl.textContent = '';
    }
    renderCandidates();
  }

  function adjustOffset(deltaMs, absolute = false) {
    S.offsetMs = absolute ? deltaMs : S.offsetMs + deltaMs;
    if (S.cues.length) {
      S.cues = N.applyOffset(S.cues, S.offsetMs);
      S.idx = -1;
      renderList();
      renderSub();
    }
    updateExtUi();
    flash(L('字幕タイミング ', 'Subtitle offset ') + fmtOffset(S.offsetMs));
    if (S.extSub && S.movieId && alive()) {
      sendBg({ type: 'extSubSet', movieId: S.movieId, payload: { name: S.extSub.name, text: S.extSub.text, offsetMs: S.offsetMs } }).catch(() => {});
    }
  }

  function syncActiveRow() {
    S.idx = S.cues.length ? currentIndex(nowMs()) : -1;
    renderSub();
    list.querySelectorAll('.nds-row.on').forEach(r => r.classList.remove('on'));
    const row = S.idx >= 0 && list.querySelector(`.nds-row[data-k="${S.idx}"]`);
    if (row) row.classList.add('on');
    scrollToActive(true);
  }

  function loadExternalText(name, text, offsetMs = 0, persist = true) {
    const parsed = N.stripSubtitleAds(N.parseSubtitles(text));
    const cleaned = parsed.map(c => ({
      rawStart: c.start, rawEnd: c.end, start: c.start, end: c.end,
      en: spoken(c.text), ja: '', jaLit: '', jaMt: '', jaNf: '',
    })).filter(c => c.en);
    if (!cleaned.length) {
      setStatus(L('字幕を読み込めませんでした（.srt / .vtt / .ttml 形式を確認してください）', 'Could not parse subtitles (check .srt / .vtt / .ttml format)'));
      return false;
    }
    S.extSub = { name: name || 'external.srt', text };
    S.offsetMs = Number(offsetMs) || 0;
    S.cues = N.applyOffset(cleaned, S.offsetMs);
    S.source = 'external';
    S.hasOfficialJa = false;
    S.idx = currentIndex(nowMs());
    S.hold = null;
    S.pausedAt = -1;
    setStatus('');
    extBox.hidden = false;
    updateExtUi();
    applyJaMode();
    applySettings();
    if (persist && S.movieId && alive()) {
      sendBg({ type: 'extSubSet', movieId: S.movieId, payload: { name: S.extSub.name, text: S.extSub.text, offsetMs: S.offsetMs } }).catch(() => {});
    }
    return true;
  }

  async function fetchExternalSubtitles() {
    if (S.searchingSubs) return;
    syncExtQueryInput(false);
    const query = extQueryInput.value.trim();
    if (!query) {
      setExtMsg(L('作品名を入力してください（例: The Intern / マイ・インターン）', 'Enter a movie or show title'), 'ng');
      extQueryInput.focus();
      return;
    }
    S.searchingSubs = true;
    extFetchBtn.disabled = true;
    setExtMsg(L('英語字幕を検索・取得中…', 'Searching and downloading English subtitles…'));
    try {
      const r = await sendBg({ type: 'searchSubtitles', query });
      if (!r || !r.ok) throw new Error((r && r.error) || '検索に失敗しました');
      S.subResolved = r.resolved || null;
      S.subCandidates = Array.isArray(r.candidates) ? r.candidates : [];
      S.subCandidateIdx = typeof r.pickedIndex === 'number' ? r.pickedIndex : 0;
      if (r.subtitle && loadExternalText(r.subtitle.name, r.subtitle.text, 0, true)) {
        const res = S.subResolved;
        const matched = res ? `${res.title}${res.year ? ` (${res.year})` : ''}` : query;
        setExtMsg(L(`✓ ${matched} の英語字幕を読み込みました（${S.cues.length}行）`, `✓ Loaded ${matched} (${S.cues.length} lines)`), 'ok');
        flash(L(`英語字幕を取得しました（${S.cues.length}行）`, `Loaded ${S.cues.length} English lines`));
      }
    } catch (e) {
      warnErr('[NDS] 1-click subtitle fetch failed', e);
      setExtMsg(L('取得できませんでした：', 'Could not fetch: ') + String(e && e.message ? e.message : e), 'ng');
    } finally {
      S.searchingSubs = false;
      extFetchBtn.disabled = false;
    }
  }

  async function pickSubtitleCandidate(idx) {
    const cand = S.subCandidates[idx];
    if (!cand || S.searchingSubs) return;
    S.searchingSubs = true;
    candListEl.querySelectorAll('.nds-cand').forEach(b => { b.disabled = true; });
    setExtMsg(L('別の字幕バージョンを読み込み中…', 'Loading selected subtitle version…'));
    try {
      const r = await sendBg({ type: 'downloadSubtitle', candidate: cand });
      if (!r || !r.ok || !r.subtitle) throw new Error((r && r.error) || '読み込み失敗');
      S.subCandidateIdx = idx;
      if (loadExternalText(r.subtitle.name, r.subtitle.text, 0, true)) {
        setExtMsg(L(`✓ 切替完了：${cand.label}（${S.cues.length}行）`, `✓ Switched to ${cand.label} (${S.cues.length} lines)`), 'ok');
        flash(L('字幕バージョンを切り替えました', 'Switched subtitle version'));
      }
    } catch (e) {
      warnErr('[NDS] candidate switch failed', e);
      setExtMsg(L('切替に失敗しました：', 'Switch failed: ') + String(e && e.message ? e.message : e), 'ng');
    } finally {
      S.searchingSubs = false;
      renderCandidates();
    }
  }

  async function handleSubtitleFile(file) {
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const extracted = await N.extractSubtitleFromBytes(buf, file.name);
      if (loadExternalText(extracted.name, extracted.text, 0, true)) {
        setExtMsg(L(`✓ ${extracted.name} を読み込みました（${S.cues.length}行）`, `✓ Loaded ${extracted.name} (${S.cues.length} lines)`), 'ok');
        flash(L(`外部字幕を読み込みました（${S.cues.length}行）`, `Loaded ${S.cues.length} subtitle lines`));
      }
    } catch (e) {
      warnErr('[NDS] external file load failed', e);
      setExtMsg(L('字幕ファイルの読み込みに失敗しました：', 'Failed to read subtitle file: ') + String(e && e.message ? e.message : e), 'ng');
    }
  }

  extQueryInput.addEventListener('input', () => { S.extQueryTouched = true; });
  for (const kev of ['keydown', 'keyup', 'keypress']) {
    extQueryInput.addEventListener(kev, e => {
      e.stopPropagation();
      if (kev === 'keydown' && e.key === 'Enter') { e.preventDefault(); fetchExternalSubtitles(); }
    });
  }
  extFetchBtn.onclick = () => fetchExternalSubtitles();
  candListEl.addEventListener('click', e => {
    const b = e.target.closest('.nds-cand');
    if (b) pickSubtitleCandidate(+b.dataset.idx);
  });

  extDrop.onclick = () => extFileInput.click();
  extFileInput.onchange = () => {
    const f = extFileInput.files[0];
    extFileInput.value = '';
    handleSubtitleFile(f);
  };
  $('.nds-ext-clear', root).onclick = () => {
    const id = S.movieId;
    S.extSub = null; S.offsetMs = 0; S.subCandidates = []; S.subCandidateIdx = -1; S.subResolved = null;
    setExtMsg('');
    if (id && alive()) sendBg({ type: 'extSubSet', movieId: id, payload: null }).catch(() => {});
    updateExtUi();
    S.movieId = null; // reload native tracks if any
  };
  extBox.querySelectorAll('.nds-off').forEach(b => {
    b.onclick = () => adjustOffset(Number(b.dataset.d));
  });
  extOffEl.onclick = () => adjustOffset(0, true);
  $('.nds-ext-search', root).onclick = () => {
    const q = (extQueryInput.value || N.parseTitleQuery(S.title || readTitle()).cleanTitle || '').trim();
    const url = q
      ? `https://www.opensubtitles.com/en/search-all/q-${encodeURIComponent(q)}/`
      : 'https://www.opensubtitles.com/';
    window.open(url, '_blank', 'noopener');
  };
  extCoverBtn.onclick = () => {
    S.settings.subBackdrop = S.settings.subBackdrop === 'opaque' ? 'none' : 'opaque';
    saveSettings();
    applySettings();
    flash(S.settings.subBackdrop === 'opaque'
      ? L('不透明背景 ON（焼込み字幕をカバー）', 'Opaque backdrop: ON')
      : L('不透明背景 OFF', 'Opaque backdrop: OFF'));
  };

  // Drag-and-drop (.srt / .vtt / .ttml / .dfxp / .zip / .gz) onto the panel or active player window
  let dragDepth = 0;
  const hasFiles = e => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const onDragEnter = e => {
    if (!watchId() || !hasFiles(e)) return;
    dragDepth++;
    root.classList.add('nds-dragging');
  };
  const onDragOver = e => {
    if (!watchId() || !hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = e => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) root.classList.remove('nds-dragging');
  };
  const onDrop = e => {
    dragDepth = 0;
    root.classList.remove('nds-dragging');
    if (!watchId() || !e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    const f = e.dataTransfer.files[0];
    if (!/\.(?:srt|vtt|ttml2?|dfxp|xml|zip|gz|txt)$/i.test(f.name)) return;
    e.preventDefault();
    e.stopPropagation();
    handleSubtitleFile(f);
  };
  window.addEventListener('dragenter', onDragEnter);
  window.addEventListener('dragover', onDragOver);
  window.addEventListener('dragleave', onDragLeave);
  window.addEventListener('drop', onDrop);

  // ---------- subtitle list ----------
  function renderList() {
    list.innerHTML = S.cues.map((c, k) =>
      `<div class="nds-row" data-k="${k}"><span class="nds-t">${fmt(c.start)}</span>` +
      `<div class="nds-rt"><div class="nds-ren">${wordsHtml([c.en.replace(/\n/g, ' ')])[0]}</div>` +
      `<div class="nds-rja">${esc(c.ja || '').replace(/\n/g, ' ')}</div></div></div>`).join('');
  }
  list.addEventListener('click', e => {
    const row = e.target.closest('.nds-row');
    if (e.target.closest('.nds-w')) {
      if (!S.showEn && row && !row.classList.contains('nds-peek')) {
        row.classList.add('nds-peek');
      }
      if (hoverCtx) askContext(hoverCtx, true);
      return;
    } // word: ask the AI
    if (!row) return;
    if (!S.showEn) row.classList.toggle('nds-peek');
    seekToCue(+row.dataset.k);
  });
  let scrollPumpTimer = null;
  list.addEventListener('scroll', () => {
    if (S.jaSource !== 'literal') return;
    clearTimeout(scrollPumpTimer);
    scrollPumpTimer = setTimeout(() => {
      const lr = list.getBoundingClientRect();
      const firstVisible = Array.from(list.querySelectorAll('.nds-row')).find(r => r.getBoundingClientRect().bottom >= lr.top);
      if (firstVisible) pumpTranslations(+firstVisible.dataset.k);
    }, 250);
  }, { passive: true });

  function updateRowJa(k) {
    const r = list.querySelector(`.nds-row[data-k="${k}"] .nds-rja`);
    if (r) r.textContent = (S.cues[k].ja || '').replace(/\n/g, ' ');
  }
  function scrollToActive(force) {
    const r = S.settings.panel && list.querySelector('.nds-row.on');
    if (!r) return;
    const top = list.scrollTop + r.getBoundingClientRect().top - list.getBoundingClientRect().top - (list.clientHeight - r.offsetHeight) / 2;
    list.scrollTo({ top, behavior: force ? 'auto' : 'smooth' });
  }

  // ---------- current line ----------
  function renderSub() {
    const c = S.cues[S.idx];
    if (!c) { subEn.innerHTML = ''; subJa.textContent = ''; return; }
    subEn.innerHTML = wordsHtml(c.en.split('\n')).map(h => '<div>' + h + '</div>').join('');
    subJa.textContent = c.ja || '';
  }
  const spoken = text => (S.settings.hideSdh ? N.stripSdh(text) : text);

  // Saved single words are underlined wherever they come up again (any inflection).
  const isSaved = w => S.savedWords && S.savedWords.size && N.lemmas(w).some(l => S.savedWords.has(l));
  function refreshSavedWords() {
    S.savedWords = new Set(S.saved.map(x => x.head.toLowerCase()).filter(h => !h.includes(' ')));
    updateDueBadge();
    if (!S.cues.length) return;
    renderSub(); renderList(); S.idx = -1;
  }

  function wordsHtml(lines) {
    let wi = 0;
    return lines.map(line => N.tokenize(line).map(tok => tok.w
      ? `<span class="nds-w${isSaved(tok.w) ? ' nds-sv' : ''}" data-i="${wi++}">${esc(tok.t)}</span>`
      : esc(tok.t)).join(''));
  }
  function currentIndex(t) {
    const cs = S.cues; let lo = 0, hi = cs.length - 1, ans = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (cs[m].start <= t + 40) { ans = m; lo = m + 1; } else hi = m - 1; }
    return ans;
  }

  let tickCount = 0;
  mainTickId = setInterval(() => {
    if (!alive()) { teardownInstance(false); return; }
    const id = watchId();
    root.style.display = id ? '' : 'none';
    if (!id) {
      document.documentElement.classList.remove('nds-panel-open', 'nds-yt-hide-native', 'nds-hide-nf', 'nds-hide-nf-dom');
    }
    document.documentElement.classList.toggle('nds-active', !!id);
    if (SITE === 'youtube' && id && S.settings.hideYoutube !== false) {
      document.documentElement.classList.add('nds-yt-hide-native');
    }
    if (!id) return;
    mount();
    if (++tickCount % 5 === 0) syncSubViewport();
    const title = readTitle();
    if (title) {
      S.title = title;
      syncExtQueryInput(false);
    }
    if (id !== S.movieId) startMovie(id);
    if (!S.cues.length) return;
    const v = video(); if (!v) return;
    const t = nowMs();
    if (S.playUntil && t >= S.playUntil) { v.pause(); S.playUntil = 0; }
    // R: loop one line
    if (S.repeat >= 0 && !v.paused) {
      const c = S.cues[S.repeat];
      if (!c || t < c.start - 2000 || t > c.end + 2000) setRepeat(-1);
      else if (t >= c.end + 150 && Date.now() - S.repeatAt > 800) { S.repeatAt = Date.now(); seekToCue(S.repeat); return; }
    }
    // auto-pause at the end of the line that was playing
    if (S.settings.autoPause && S.repeat < 0 && S.idx >= 0 && !v.paused && S.pausedAt !== S.idx) {
      const c = S.cues[S.idx];
      if (t >= c.end - 60 && t < c.end + 400) { v.pause(); S.pausedAt = S.idx; }
    }
    let k = currentIndex(t);
    if (S.hold) {
      if (Date.now() > S.hold.until || k >= S.hold.idx) S.hold = null; else k = S.hold.idx;
    }
    if (k !== S.idx) {
      S.idx = k;
      root.classList.remove('nds-reveal');
      renderSub();
      list.querySelectorAll('.nds-row.on').forEach(r => r.classList.remove('on'));
      const row = list.querySelector(`.nds-row[data-k="${k}"]`);
      if (row) row.classList.add('on');
      scrollToActive(false);
      pumpTranslations();
    }
    // Keep the most recent line visible a bit longer when paused so toggling EN to check your answer works even if paused slightly late
    const gapGrace = v.paused ? 4000 : 800;
    root.classList.toggle('nds-gap', S.idx >= 0 && t > S.cues[S.idx].end + gapGrace);
  }, 100);

  // ---------- loading subtitles (Netflix, YouTube, Prime Video) ----------
  const onInjectMsg = ev => {
    if (destroyed || ev.source !== window || !ev.data) return;
    const d = ev.data;
    if (d.__nds === 'tracks') {
      const movieId = d.movieId || (SITE === 'prime' ? watchId() : '');
      const tracks = d.tracks || [];
      if (SITE === 'prime') {
        if (d.movieId) S.primeMeta.movieId = d.movieId;
        if (d.title) S.primeMeta.title = d.title;
      }
      if (!movieId) return;
      if (tracks.length) {
        S.tracksByMovie[movieId] = tracks;
        S.lastTracksMovie = movieId;
      }
      if (d.title && S.movieId === movieId) S.title = d.title;
      if (S.movieId !== movieId || S.loadingId === movieId || S.source === 'external') return;
      if (S.source !== 'track') {
        if (tracks.length) loadTracks(movieId);
        else if (SITE === 'youtube') setStatus(L('この動画には英語字幕が見つかりませんでした（📄から外部字幕も読めます）', 'No English subtitles found (you can load an .srt/.vtt via 📄)'));
      } else if (!S.hasOfficialJa) {
        loadJa(movieId).then(ok => { if (ok && S.settings.jaMode === 'official') applyJaMode(); });
      }
      return;
    }

    // YouTube live /api/timedtext response captured from the page's own player
    if (d.__nds === 'yt_timedtext' && SITE === 'youtube') {
      const mid = d.movieId || watchId();
      if (!mid || !d.body) return;
      const meta = d.url ? N.classifyYouTubeTimedtextUrl(d.url) : {
        lang: String(d.lang || ''),
        kind: String(d.kind || ''),
        tlang: String(d.tlang || ''),
        effectiveLang: String(d.tlang || d.lang || ''),
        isEnglish: /^en(?:$|[-_])/i.test(String(d.tlang || d.lang || '')),
        canStripTlangForEn: !/^en(?:$|[-_])/i.test(String(d.tlang || d.lang || '')) && /^en(?:$|[-_])/i.test(String(d.lang || '')) && !!d.tlang,
      };
      const entry = { ...d, lang: meta.lang, kind: meta.kind, tlang: meta.tlang, isEnglish: meta.isEnglish };
      const listForMovie = S.ytTimedtextByMovie[mid] || (S.ytTimedtextByMovie[mid] = []);
      listForMovie.push(entry);
      if (S.movieId !== mid || S.source === 'external') return;
      const isTlang = !!meta.tlang && meta.tlang.toLowerCase().startsWith(lang().split('-')[0]);
      if (meta.isEnglish && (S.source !== 'track' || (!meta.kind && S.isAsrTrack))) {
        const parsed = N.parseSubtitles(d.body);
        if (parsed.length && N.isLikelyEnglishCues(parsed)) {
          installTrackCues(mid, parsed, meta.kind === 'asr');
        }
      } else if (isTlang) {
        const parsed = N.parseSubtitles(d.body);
        if (parsed.length) S.ytTlangCues = parsed;
      }
      return;
    }

    // Prime Video direct subtitle response captured from network
    if (d.__nds === 'prime_sub_body' && SITE === 'prime') {
      S.primeSubBodies.push({ url: d.url, text: d.text, at: Date.now() });
      if (S.primeSubBodies.length > 10) S.primeSubBodies.shift();
      if (S.movieId && S.source === 'none') tryPrimeCapturedBodies(S.movieId);
      return;
    }

    // Prime Video performance resource URLs scan
    if (d.__nds === 'prime_resource_urls' && SITE === 'prime' && Array.isArray(d.urls)) {
      if (S.movieId && S.source === 'none') tryPrimeResourceUrls(S.movieId, d.urls);
    }
  };
  window.addEventListener('message', onInjectMsg);

  function looksEnglish(cues) {
    const sample = cues.slice(0, 12).map(c => c.text).join(' ');
    const asciiLetters = (sample.match(/[A-Za-z]/g) || []).length;
    const jpChars = (sample.match(/[ぁ-んァ-ン一-龥]/g) || []).length;
    return asciiLetters > 20 && asciiLetters > jpChars * 2;
  }

  function tryPrimeCapturedBodies(id) {
    for (let i = S.primeSubBodies.length - 1; i >= 0; i--) {
      const parsed = N.parseSubtitles(S.primeSubBodies[i].text);
      if (parsed.length && looksEnglish(parsed)) {
        installTrackCues(id, parsed, false);
        return true;
      }
    }
    return false;
  }

  async function tryPrimeResourceUrls(id, urls) {
    for (const url of urls.slice(-4).reverse()) {
      if (S.movieId !== id || S.source !== 'none') return;
      try {
        const text = await fetchText(url);
        const parsed = N.parseSubtitles(text);
        if (parsed.length && looksEnglish(parsed)) {
          installTrackCues(id, parsed, false);
          return;
        }
      } catch (e) { /* ignore */ }
    }
  }

  let fallbackTimer = null;
  function startMovie(id) {
    S.movieId = id; S.cues = []; S.idx = -1; S.source = 'none'; S.jaSource = 'none';
    S.showEn = true; // always start each new video with English + Japanese visible
    S.hasOfficialJa = false; S.isAsrTrack = false; S.ytTlangCues = null;
    S.extSub = null; S.offsetMs = 0; S.pausedAt = -1; S.hold = null;
    S.subCandidates = []; S.subCandidateIdx = -1; S.subResolved = null; S.extQueryTouched = false;
    extQueryInput.value = ''; setExtMsg(''); syncExtQueryInput(true);
    if (S.repeat >= 0) setRepeat(-1);
    list.innerHTML = ''; renderSub(); updateExtUi(); applySettings();
    extBox.hidden = true;
    setStatus(L('字幕を読み込み中…', 'Loading subtitles…'));
    clearTimeout(fallbackTimer);

    // First check if a saved external .srt/.vtt exists for this video (e.g. Prime Video Japan)
    const initNative = () => {
      if (S.movieId !== id || S.source === 'external') return;
      if (S.tracksByMovie[id] && S.tracksByMovie[id].length) {
        loadTracks(id);
      } else if (SITE === 'youtube' && S.ytTimedtextByMovie[id]) {
        const enHit = S.ytTimedtextByMovie[id].find(x => x.isEnglish);
        if (enHit) {
          const parsed = N.parseSubtitles(enHit.body);
          if (parsed.length && N.isLikelyEnglishCues(parsed)) { installTrackCues(id, parsed, enHit.kind === 'asr'); return; }
        }
      } else if (SITE === 'prime') {
        if (tryPrimeCapturedBodies(id)) return;
        window.postMessage({ __nds: 'prime_scan_perf' }, '*');
      }

      const waitMs = SITE === 'prime' ? 4500 : SITE === 'youtube' ? 7000 : 9000;
      fallbackTimer = setTimeout(() => {
        if (S.movieId !== id || S.source !== 'none') return;
        if (SITE === 'prime') {
          extBox.hidden = false;
          syncExtQueryInput(false);
          setStatus(L(
            '英語字幕トラックがありません。上の「⚡ 英語字幕をワンクリック取得」を押すと自動で読み込みます。',
            'No English track found. Click "⚡ Fetch English subtitles" above to load automatically.'
          ));
        } else if (SITE === 'youtube') {
          startDomMode();
        } else {
          startDomMode();
        }
      }, waitMs);
    };

    if (alive()) {
      sendBg({ type: 'extSubGet', movieId: id })
        .then(r => {
          if (S.movieId !== id) return;
          if (r && r.ok && r.sub && r.sub.text) {
            if (loadExternalText(r.sub.name, r.sub.text, r.sub.offsetMs, false)) return;
          }
          initNative();
        })
        .catch(() => initNative());
    } else {
      initNative();
    }
  }

  function pickTrack(tracks, langPrefix) {
    const lp = String(langPrefix || '').toLowerCase();
    const c = tracks.filter(t => String(t.lang || '').toLowerCase().startsWith(lp) && !t.forced);
    c.sort((a, b) => {
      const rank = t => (t.type === 'subtitles' ? 0 : t.type === 'closedcaptions' ? 1 : t.type === 'asr' ? 2 : 3);
      return rank(a) - rank(b);
    });
    return c[0];
  }
  function pickUrl(track) {
    const order = ['json3', 'webvtt-lssdh-ios8', 'webvtt', 'vtt', 'dfxp-ls-sdh', 'ttmlv2', 'ttml2', 'ttml', 'dfxp', 'simplesdh', 'imsc1.1', 'xml'];
    for (const p of order) if (track.urls && track.urls[p]) return track.urls[p];
    const any = track.urls && Object.keys(track.urls).find(p => !/cmisc|image/i.test(p));
    return any ? track.urls[any] : null;
  }
  async function loadSub(track) {
    if (!track || !track.urls) return null;
    const primary = pickUrl(track);
    const urls = [primary, ...(Object.values(track.urls).filter(u => u && u !== primary))];
    for (const url of urls) {
      try {
        const text = await fetchSubUrl(url);
        if (!text || !text.trim()) continue;
        const cues = N.parseSubtitles(text);
        if (cues.length) return cues;
      } catch (e) { /* try next format URL */ }
    }
    return null;
  }

  function installTrackCues(id, rawCues, isAsr) {
    if (S.movieId !== id || S.source === 'external') return;
    const cleaned = rawCues.map(c => ({
      rawStart: c.start, rawEnd: c.end, start: c.start, end: c.end,
      en: spoken(c.text), ja: '', jaLit: '', jaMt: '', jaNf: '',
    })).filter(c => c.en);
    if (!cleaned.length) return;
    // Safeguard: never install Japanese auto-translated captions as English cues
    if ((SITE === 'youtube' || SITE === 'prime') && !N.isLikelyEnglishCues(cleaned)) return;
    S.cues = S.offsetMs ? N.applyOffset(cleaned, S.offsetMs) : cleaned;
    S.source = 'track';
    S.isAsrTrack = !!isAsr;
    S.idx = -1;
    setStatus(isAsr ? L('英語の自動生成字幕を読み込みました', 'Loaded auto-generated English captions') : '');
    applyJaMode();
    applySettings();
    checkPendingSeek(id);
  }

  async function loadTracks(id) {
    S.loadingId = id;
    try {
      const tracks = S.tracksByMovie[id] || [];
      const enTrack = pickTrack(tracks, 'en');
      if (!enTrack) {
        if (SITE === 'prime') {
          extBox.hidden = false;
          syncExtQueryInput(false);
          setStatus(L(
            'この作品には英語字幕トラックがありません。上の「⚡ 英語字幕をワンクリック取得」を押すと自動で読み込みます。',
            'No English track on this title. Click "⚡ Fetch English subtitles" above to load automatically.'
          ));
        } else {
          setStatus(L('この作品は英語字幕が見つかりませんでした', 'No English subtitles for this title'));
        }
        return;
      }
      const en = await loadSub(enTrack);
      if (S.movieId !== id || S.source === 'external') return;
      if (!en) {
        // On YouTube, direct timedtext fetch can return empty when POToken is required:
        // trigger YouTube's own player to fetch English captions so our read-only observer catches it.
        if (SITE === 'youtube' && !S.ytTriggerSent[id]) {
          S.ytTriggerSent[id] = true;
          applySettings(); // hide YouTube's native caption & "Click for settings" toast before triggering CC
          window.postMessage({ __nds: 'yt_trigger_captions', lang: 'en' }, '*');
          setStatus(L('YouTubeから英語字幕を取得中…', 'Fetching English captions from YouTube…'));
          return;
        }
        setStatus(L('英語字幕の読み込みに失敗しました', 'Could not load English subtitles'));
        return;
      }
      installTrackCues(id, en, !!enTrack.isAsr);
      const ja = await loadJa(id);
      if (S.movieId !== id || S.source === 'external') return;
      if (!ja && S.settings.jaMode === 'official') {
        setStatus(L('公式の日本語字幕がないため、直訳／機械翻訳を使います', 'No official subtitles in your language here, using literal / machine translation'));
      }
      applyJaMode(); applySettings();
    } catch (e) {
      if (isReloaded(e)) return orphaned();
      warnErr('[NDS] subtitle load failed', e);
      setStatus(L('字幕の取得に失敗しました。ページを再読み込みしてください', 'Could not load the subtitles. Reload the page.'));
    } finally {
      if (S.loadingId === id) S.loadingId = null;
    }
  }

  async function loadJa(id) {
    let ja = null;
    try {
      const tracks = S.tracksByMovie[id] || [];
      const targetLang = SITE === 'netflix' ? N.netflixLang(lang()) : lang().split('-')[0];
      ja = await loadSub(pickTrack(tracks, targetLang));
    } catch (e) { /* literal / machine translation still works */ }
    if (!ja || S.movieId !== id || S.source !== 'track') return false;
    N.alignCues(S.cues, ja).forEach((t, k) => { S.cues[k].jaNf = t; });
    S.hasOfficialJa = true;
    return true;
  }

  // Fallback for YouTube tlang=<lang> when Google Translate fails/rate-limits
  async function loadYoutubeTlangFallback() {
    if (SITE !== 'youtube' || S.ytTlangCues) return S.ytTlangCues;
    const tracks = S.tracksByMovie[S.movieId] || [];
    const enTrack = pickTrack(tracks, 'en');
    if (!enTrack || !enTrack.isTranslatable || !enTrack.urls || !enTrack.urls.xml) return null;
    try {
      const u = new URL(enTrack.urls.xml);
      u.searchParams.set('tlang', lang());
      u.searchParams.set('fmt', 'json3');
      const text = await fetchSubUrl(u.toString());
      const parsed = N.parseSubtitles(text);
      if (parsed.length) S.ytTlangCues = parsed;
    } catch (e) { /* ignore */ }
    return S.ytTlangCues;
  }

  // Select which Japanese line to show:
  // - 'official': platform's official subtitles (if available)
  // - 'literal': AI literal Japanese (直訳日本語) with local caching + automatic fast MT fallback
  // - 'machine': fast free machine translation (Google Translate / YouTube tlang / Chrome Translator)
  function applyJaMode() {
    if (S.source === 'none') return;
    const mode = S.settings.jaMode || (S.settings.jaOfficial ? 'official' : 'literal');
    const useOfficial = mode === 'official' && S.hasOfficialJa && S.source === 'track';
    const useAiLiteral = mode === 'literal' && !!S.ai && aiLiteralOk();
    S.jaSource = useOfficial ? 'official' : useAiLiteral ? 'literal' : 'machine';
    S.cues.forEach(c => {
      if (S.jaSource === 'official') c.ja = c.jaNf || '';
      else if (S.jaSource === 'literal') c.ja = c.jaLit || c.jaMt || '';
      else c.ja = c.jaMt || c.jaLit || '';
    });
    renderList(); syncActiveRow();
    if (!useOfficial) startTranslationPump();
  }

  // Read only spoken caption segments on YouTube (excludes .ytp-caption-window-top "Click for settings" banner)
  const YT_UI_NOISE_RE = /(?:click for settings|auto-generated|^japanese$|^english$|^日本語$|^英語$)/i;
  function readYouTubeDomCaption() {
    const segs = document.querySelectorAll('#ytp-caption-window-container .caption-window:not(.ytp-caption-window-top) .ytp-caption-segment, .ytp-caption-window-container .caption-window:not(.ytp-caption-window-top) .ytp-caption-segment');
    if (!segs.length) return '';
    const parts = [];
    for (const s of segs) {
      const t = N.cleanText(s.innerHTML);
      if (!t || YT_UI_NOISE_RE.test(t)) continue;
      parts.push(t);
    }
    return spoken(parts.join(' ').replace(/\s+/g, ' ').trim());
  }

  // Fallback: read the lines the player itself renders (Netflix / YouTube DOM captions)
  function startDomMode() {
    S.source = 'dom'; S.jaSource = (S.settings.jaMode === 'literal' && S.ai && aiLiteralOk()) ? 'literal' : 'machine';
    applySettings(); // hide native YouTube/Netflix captions visually (opacity:0) so they never double-render behind ours
    setStatus(SITE === 'youtube'
      ? L('簡易モード：YouTubeの字幕(CC)を英語にしてください（または📄から.srtを読み込み）', 'Simple mode: turn on English CC on YouTube (or load an .srt via 📄)')
      : L('簡易モード：Netflixの字幕を英語にしてください（一覧は再生に合わせて増えます）', "Simple mode: set Netflix's subtitles to English (the list grows as it plays)"));
    startTranslationPump();
    checkPendingSeek(S.movieId);
    let last = '', switchedYtLang = false;
    if (domModeObs) domModeObs.disconnect();
    const obs = domModeObs = new MutationObserver(() => {
      if (destroyed || S.source !== 'dom') { obs.disconnect(); return; }
      let text = '';
      if (SITE === 'youtube') {
        text = readYouTubeDomCaption();
        // If YouTube CC is currently set to Japanese auto-translate (contains kana), switch it to English instead of scraping Japanese
        if (text && !N.isLikelyEnglishCues([{ text }])) {
          if (!switchedYtLang) {
            switchedYtLang = true;
            window.postMessage({ __nds: 'yt_trigger_captions', lang: 'en' }, '*');
          }
          return;
        }
      } else {
        const box = $('.player-timedtext');
        text = box ? spoken(N.cleanText(box.innerHTML)) : '';
      }
      if (!text || text === last) return;
      last = text;
      const t = nowMs();
      const prev = S.cues[S.cues.length - 1];
      if (prev && prev.end > t) prev.end = t;
      S.cues.push({ rawStart: t, rawEnd: t + 4000, start: t, end: t + 4000, en: text, ja: '', jaLit: '', jaMt: '', jaNf: '' });
      S.cues.sort((a, b) => a.start - b.start);
      renderList(); syncActiveRow(); pumpTranslations();
    });
    obs.observe(document.body, { subtree: true, childList: true, characterData: true });
  }

  // Chrome's built-in Translator API (on-device), used when Google translate fails.
  async function initTranslator(fromGesture) {
    if (S.translator) return pumpTranslations();
    if (!('Translator' in self)) { setStatus(L('このChromeでは内蔵翻訳が使えません（Chrome 138以降のPC版が必要）', "This Chrome has no built-in translator (desktop Chrome 138 or later)")); return; }
    try {
      const opts = { sourceLanguage: 'en', targetLanguage: N.chromeLang(lang()) };
      const av = await Translator.availability(opts);
      if (av === 'unavailable') { setStatus(L('英→日の内蔵翻訳がこの環境では使えません', `Chrome's built-in translator can't do English → ${N.LANGS[lang()][1]} here`)); return; }
      if (av !== 'available' && !fromGesture) {
        setStatus('');
        statusEl.innerHTML = L('翻訳モデルが未ダウンロードです <button class="nds-dl">ダウンロードして有効化</button>', 'The translation model is not downloaded <button class="nds-dl">Download and turn on</button>');
        statusEl.hidden = false;
        $('.nds-dl', statusEl).onclick = e => { e.stopPropagation(); initTranslator(true); };
        return;
      }
      setStatus(L('翻訳モデルを準備中…', 'Preparing the translation model…'));
      S.translator = await Translator.create({
        ...opts,
        monitor(m) { m.addEventListener('downloadprogress', e => setStatus(L('翻訳モデルをダウンロード中… ', 'Downloading the translation model… ') + Math.round(e.loaded * 100) + '%')); },
      });
      setStatus('');
      pumpTranslations();
    } catch (e) {
      warnErr('[NDS] translator', e);
      setStatus(L('翻訳の準備に失敗しました', 'Could not set up translation'));
    }
  }

  // ---------- translation pipeline (AI literal with IndexedDB cache + fast MT fallback) ----------
  const googleOk = () => Date.now() - S.googleFailedAt > 10 * 60 * 1000;
  const aiLiteralOk = () => Date.now() - S.aiLiteralFailedAt > 5 * 60 * 1000;
  const startTranslationPump = () => {
    if (!alive()) { teardownInstance(false); return; }
    if (S.jaSource === 'literal' && S.ai && aiLiteralOk()) return pumpTranslations();
    return googleOk() ? pumpTranslations() : initTranslator(false);
  };
  const googleTranslate = texts => sendBg({ type: 'gtranslate', texts, tl: lang() })
    .then(r => (r && r.ok && Array.isArray(r.texts) ? r.texts : Promise.reject(new Error(r ? r.error : 'no response'))));

  const unitsOf = en => {
    const lines = en.split('\n');
    return lines.length > 1 && lines.every(l => /^\s*-/.test(l)) ? lines : [lines.join(' ')];
  };

  async function translateBatchFast(ens, batchCues) {
    if (!alive()) throw new Error('extension reloaded');
    const units = ens.map(unitsOf), flat = units.flat();
    let out = null;
    if (googleOk()) {
      try { out = await googleTranslate(flat); } catch (e) {
        if (isReloaded(e)) throw e;
        warnErr('[NDS] Google translate failed, trying fallback', e);
        S.googleFailedAt = Date.now();
      }
    }
    // YouTube tlang fallback before Chrome's on-device translator
    if (!out && SITE === 'youtube' && Array.isArray(batchCues) && batchCues.length) {
      const tlangCues = await loadYoutubeTlangFallback();
      if (tlangCues && tlangCues.length) return N.alignCues(batchCues, tlangCues);
    }
    if (!out) {
      if (!alive()) throw new Error('extension reloaded');
      if (!S.translator) { initTranslator(false); return null; }
      out = [];
      for (const u of flat) out.push(await S.translator.translate(u));
    }
    let i = 0;
    return units.map(us => us.map(() => out[i++] || '').join('\n'));
  }

  async function translateBatchLiteralAi(ens, contextLines) {
    const r = await sendBg({
      type: 'translateLiteral',
      provider: S.ai,
      system: N.literalSystem(lang()),
      prompt: N.literalPrompt(lang(), ens, contextLines),
      schema: N.literalSchema(),
      geminiSchema: N.geminiLiteralSchema(),
      count: ens.length,
    });
    if (!r || !r.ok || typeof r.text !== 'string') throw new Error((r && r.error) || 'no literal response');
    return N.parseLiteralResponse(r.text, ens.length);
  }

  const memCache = new Map();
  async function readCache(keys) {
    const out = {};
    const missing = [];
    for (const k of keys) {
      if (memCache.has(k)) out[k] = memCache.get(k);
      else missing.push(k);
    }
    if (missing.length && alive()) {
      try {
        const r = await sendBg({ type: 'cacheGet', keys: missing });
        if (r && r.ok && r.hits) {
          for (const [k, v] of Object.entries(r.hits)) {
            memCache.set(k, v);
            out[k] = v;
          }
        }
      } catch (e) { /* cache unavailable; continue cleanly */ }
    }
    return out;
  }
  function writeCache(entries) {
    const valid = {};
    for (const [k, v] of Object.entries(entries)) {
      if (v && v.trim()) { memCache.set(k, v); valid[k] = v; }
    }
    if (Object.keys(valid).length && alive()) {
      sendBg({ type: 'cacheSet', entries: valid }).catch(() => {});
    }
  }

  let pendingPumpFocus = null;
  async function pumpTranslations(focusIdx) {
    if (!alive()) { teardownInstance(false); return; }
    if (S.translating) {
      pendingPumpFocus = typeof focusIdx === 'number' ? focusIdx : Math.max(0, S.idx);
      return;
    }
    if (S.jaSource !== 'literal' && S.jaSource !== 'machine') return;
    if (S.jaSource === 'machine' && !googleOk() && !S.translator && SITE !== 'youtube') return;
    S.translating = true;
    pendingPumpFocus = null;
    const cues = S.cues;
    const modeAtStart = S.jaSource;
    const isAiLit = modeAtStart === 'literal' && !!S.ai && aiLiteralOk();
    const field = isAiLit ? 'jaLit' : 'jaMt';
    const cacheMode = isAiLit ? 'lit:' + S.ai : 'mt';
    let stale = false;
    try {
      for (;;) {
        if (!alive()) { teardownInstance(false); break; }
        const from = typeof focusIdx === 'number' ? Math.max(0, focusIdx) : Math.max(0, S.idx);
        const batchIdx = N.planTranslationBatch(cues, from, {
          field,
          maxItems: isAiLit ? 20 : 30,
          maxChars: 1500,
          lookahead: isAiLit ? 45 : Infinity,
        });
        if (!batchIdx.length) break;

        // 1) Check persistent local cache first (zero extra requests on rewinds/replays/reloads)
        const keys = batchIdx.map(idx => N.translationCacheKey(S.movieId, lang(), cacheMode, cues[idx].en, idx > 0 ? cues[idx - 1].en : ''));
        const cached = await readCache(keys);
        if (!alive()) { teardownInstance(false); break; }
        if (S.cues !== cues || S.jaSource !== modeAtStart) { stale = true; break; }

        const uncachedIdx = [];
        const uncachedKeys = [];
        batchIdx.forEach((idx, pos) => {
          const hit = cached[keys[pos]];
          if (hit) {
            cues[idx][field] = hit;
            cues[idx].ja = hit;
            updateRowJa(idx);
            if (idx === S.idx) subJa.textContent = hit;
          } else {
            uncachedIdx.push(idx);
            uncachedKeys.push(keys[pos]);
          }
        });
        if (!uncachedIdx.length) continue;

        // 2) Translate only uncached cues (AI literal batch, with automatic fast MT fallback)
        const uncachedCues = uncachedIdx.map(idx => cues[idx]);
        const uncachedEns = uncachedCues.map(c => c.en);
        let out = null;
        let usedAi = false;
        if (isAiLit) {
          const first = uncachedIdx[0];
          const contextLines = [first > 1 ? cues[first - 2].en : '', first > 0 ? cues[first - 1].en : ''].filter(Boolean);
          try {
            out = await translateBatchLiteralAi(uncachedEns, contextLines);
            usedAi = true;
          } catch (e) {
            if (isReloaded(e)) { teardownInstance(false); break; }
            warnErr('[NDS] AI literal batch failed, falling back to fast MT', e);
            S.aiLiteralFailedAt = Date.now();
            out = await translateBatchFast(uncachedEns, uncachedCues);
          }
        } else {
          out = await translateBatchFast(uncachedEns, uncachedCues);
        }

        if (destroyed || S.cues !== cues) { stale = !destroyed; break; }
        if (!out) break;

        const toCache = {};
        uncachedIdx.forEach((idx, pos) => {
          const text = out[pos] || ' ';
          if (usedAi) {
            cues[idx].jaLit = text;
            toCache[uncachedKeys[pos]] = text;
          } else {
            cues[idx].jaMt = text;
            // If AI failed and we fell back, fill jaLit only in memory (do not cache MT under AI key)
            if (isAiLit) cues[idx].jaLit = text;
            else toCache[uncachedKeys[pos]] = text;
          }
          if (S.jaSource === modeAtStart) {
            cues[idx].ja = text;
            const curPos = cues.indexOf(cues[idx]);
            updateRowJa(curPos);
            if (curPos === S.idx) subJa.textContent = text;
          }
        });
        writeCache(toCache);
        if (isAiLit && !usedAi) { S.jaSource = 'machine'; stale = true; break; } // continue smoothly in fast MT mode
        focusIdx = undefined;
      }
    } catch (e) { warnErr('[NDS] translate', e); }
    S.translating = false;
    if (!destroyed && alive() && (stale || pendingPumpFocus !== null)) {
      const nextFocus = pendingPumpFocus;
      pendingPumpFocus = null;
      pumpTranslations(nextFocus !== null ? nextFocus : undefined);
    }
  }

  // ---------- hover dictionary ----------
  let hoverCtx = null;
  subEn.addEventListener('mouseover', e => onWordOver(e, subEn, S.cues[S.idx]));
  subEn.addEventListener('click', e => { if (e.target.closest('.nds-w') && hoverCtx) askContext(hoverCtx, true); });
  list.addEventListener('mouseover', e => {
    const row = e.target.closest('.nds-row'); if (!row) return;
    onWordOver(e, row, S.cues[+row.dataset.k]);
  });
  list.addEventListener('mouseout', e => { if (e.target.closest('.nds-w')) endHover(e); });

  function onWordOver(e, box, c) {
    const w = e.target.closest('.nds-w');
    if (!w || !S.dict || !c) return;
    clearTimeout(hideTimer);
    const words = N.tokenize(c.en.replace(/\n/g, ' ')).filter(t => t.w).map(t => t.w);
    const i = +w.dataset.i;
    const word = N.lookupWord(S.dict, words[i]);
    const phrase = N.lookupPhrase(S.dict, words, i);
    root.querySelectorAll('.nds-hl').forEach(x => x.classList.remove('nds-hl'));
    if (phrase) for (let j = phrase.start; j < phrase.end; j++) {
      const s = box.querySelector(`.nds-w[data-i="${j}"]`); if (s) s.classList.add('nds-hl');
    }
    w.classList.add('nds-hl');
    const target = phrase ? words.slice(phrase.start, phrase.end).join(' ') : words[i];
    const ctx = hoverCtx = { word, phrase, surface: words[i], target, cue: c };
    showPop(w, ctx);
    askContext(ctx, false);
    const v = video();
    if (S.settings.hoverPause && v && !v.paused) { v.pause(); S.hoverPaused = true; }
  }

  function entryHtml(head, mean, kind, maxSenses = 5) {
    const [first, ...rest] = mean === null ? ['…'] : mean.split(' / ').slice(0, maxSenses).map(esc);
    return `<div class="nds-e"><div class="nds-eh"><b>${esc(head)}</b>` +
      (kind ? `<span class="nds-kind">${kind}</span>` : '') +
      `<button class="nds-star" data-head="${esc(head)}" title="${L('保存', 'Save')}">☆</button></div>` +
      `<div class="nds-em"${mean === null ? ` data-def="${esc(head)}"` : ''}>${first}${rest.length ? `<span class="nds-more"><br>${rest.join('<br>')}</span>` : ''}</div></div>`;
  }
  const defCache = new Map();
  const defOf = head => {
    if (!defCache.has(head)) defCache.set(head, translateBatchFast([head]).then(o => (o && o[0]) || '').catch(() => ''));
    return defCache.get(head);
  };
  function showPop(anchor, ctx) {
    let html = '';
    ctx.defs = ctx.defs || {};
    if (isJa()) {
      if (ctx.phrase) html += entryHtml(ctx.phrase.head, ctx.phrase.mean, '熟語');
      if (ctx.word) html += entryHtml(ctx.word.head, ctx.word.mean, ctx.phrase ? '単語' : '', ctx.phrase ? 2 : 5);
      if (!html) html = `<div class="nds-e"><b>${esc(ctx.surface)}</b><div class="nds-em">辞書に見つかりませんでした</div></div>`;
    } else {
      if (ctx.phrase) html += entryHtml(ctx.phrase.head, null, 'idiom');
      html += entryHtml(ctx.word ? ctx.word.head : ctx.surface, null, ctx.phrase ? 'word' : '');
    }
    const withAi = !!(S.ai || lmState !== 'unavailable');
    const fold = withAi && /nds-more/.test(html);
    pop.innerHTML = '<div class="nds-ctx"></div>' +
      `<div class="nds-dict${fold ? ' nds-folded' : ''}">${html}` +
      (fold ? '<button class="nds-dmore">辞書をもっと見る</button>' : '') + '</div>';
    pop.querySelectorAll('.nds-star').forEach(b => {
      if (S.saved.some(s => s.head === b.dataset.head)) { b.textContent = '★'; b.classList.add('on'); }
    });
    pop.querySelectorAll('[data-def]').forEach(el => defOf(el.dataset.def).then(d => {
      ctx.defs[el.dataset.def] = d;
      if (el.isConnected) { el.textContent = d || '—'; if (popAnchor) placePop(popAnchor); }
    }));
    pop.hidden = false;
    placePop(anchor);
  }
  let popAnchor = null;
  function placePop(anchor) {
    popAnchor = anchor;
    const r = anchor.getBoundingClientRect();
    const pw = Math.min(360, window.innerWidth - 16);
    pop.style.width = pw + 'px';
    if (panel.contains(anchor)) {
      const top = r.top + r.height / 2 - pop.offsetHeight / 2;
      pop.style.left = Math.max(8, panel.getBoundingClientRect().left - pop.offsetWidth - 6) + 'px';
      pop.style.top = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 8, top)) + 'px';
      pop.style.bottom = '';
      return;
    }
    pop.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left + r.width / 2 - pw / 2)) + 'px';
    pop.style.bottom = (window.innerHeight - r.top - 2) + 'px';
    pop.style.top = '';
  }
  pop.addEventListener('click', e => {
    if (e.target.closest('.nds-dmore')) { $('.nds-dict', pop).classList.remove('nds-folded'); e.target.remove(); return; }
    if (e.target.closest('.nds-ctx-opt')) { if (alive()) chrome.runtime.sendMessage({ type: 'openOptions' }); else orphaned(); return; }
    if (e.target.closest('.nds-lm')) { const ctx = hoverCtx; lmInit(true).then(() => { if (ctx && hoverCtx === ctx) askContext(ctx, true); }); return; }
    const b = e.target.closest('.nds-star'); if (!b || !hoverCtx) return;
    const head = b.dataset.head;
    const at = S.saved.findIndex(s => s.head === head);
    if (at >= 0) { S.saved.splice(at, 1); b.textContent = '☆'; b.classList.remove('on'); }
    else {
      const ent = [hoverCtx.phrase, hoverCtx.word].find(x => x && x.head === head);
      S.saved.unshift({
        head, mean: isJa() ? (ent ? ent.mean : '') : (hoverCtx.defs || {})[head] || '',
        ctx: hoverCtx.ctxMean || '', info: hoverCtx.ctxInfo || null,
        context: hoverCtx.cue.en.replace(/\n/g, ' '), ja: (hoverCtx.cue.ja || '').replace(/\n/g, ' '),
        ...around(hoverCtx.cue), movieId: S.movieId, site: SITE, url: location.href,
        title: S.title || '', time: hoverCtx.cue.start, at: Date.now(),
      });
      b.textContent = '★'; b.classList.add('on');
    }
    saveSaved();
  });

  function endHover(e) {
    const to = e.relatedTarget;
    if (to && (subEn.contains(to) || pop.contains(to) || (list.contains(to) && to.closest('.nds-w')))) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hidePop, 300);
  }
  let hideTimer = null;
  function hidePop() {
    pop.hidden = true; hoverCtx = null;
    root.querySelectorAll('.nds-hl').forEach(x => x.classList.remove('nds-hl'));
    const v = video();
    if (S.hoverPaused && v && v.paused) { if (S.inPanel) S.panelPaused = true; else v.play(); }
    S.hoverPaused = false;
  }
  subEn.addEventListener('mouseleave', endHover);
  pop.addEventListener('mouseleave', endHover);
  pop.addEventListener('mouseenter', () => clearTimeout(hideTimer));

  panel.addEventListener('mouseenter', () => {
    S.inPanel = true;
    const v = video();
    if (S.settings.hoverPause && v && !v.paused) { v.pause(); S.panelPaused = true; }
  });
  function leavePanel(e) {
    const to = e.relatedTarget;
    if (to && (panel.contains(to) || pop.contains(to))) return;
    S.inPanel = false;
    const v = video();
    if (S.panelPaused && !S.hoverPaused && v && v.paused) v.play();
    S.panelPaused = false;
  }
  panel.addEventListener('mouseleave', leavePanel);
  pop.addEventListener('mouseleave', e => { if (S.inPanel) leavePanel(e); });

  // ---------- meaning in context (Claude / Gemini / Chrome built-in AI) ----------
  const lmOpts = () => ({ expectedInputs: [{ type: 'text', languages: ['en'] }],
    expectedOutputs: [{ type: 'text', languages: [...new Set([N.chromeLang(lang()).split('-')[0], 'en'])] }] });
  const lmSystem = () => N.lmSystem(lang());
  const lmSchema = () => N.lmSchema(lang());
  const ctxCache = new Map();

  const ctxKey = ctx => `${isJa() ? '' : lang() + '|'}${S.movieId}|${ctx.cue.start}|${ctx.target.toLowerCase()}`;
  let ctxStore = {}, ctxSaveTimer = null;
  if (alive()) chrome.storage.local.get('nds_ctx', r => { ctxStore = r.nds_ctx || {}; });
  function rememberCtx(key, info) {
    ctxStore[key] = { info, at: Date.now() };
    clearTimeout(ctxSaveTimer);
    ctxSaveTimer = setTimeout(() => {
      const keys = Object.keys(ctxStore);
      if (keys.length > 3000) keys.sort((a, b) => ctxStore[a].at - ctxStore[b].at).slice(0, keys.length - 3000).forEach(k => delete ctxStore[k]);
      if (alive()) chrome.storage.local.set({ nds_ctx: ctxStore });
    }, 1000);
  }
  let lmBase = null, lmState = 'unknown';

  async function lmInit(fromGesture) {
    if (lmBase || lmState === 'loading') return;
    let av = 'unavailable';
    try { if ('LanguageModel' in self) av = await LanguageModel.availability(lmOpts()); } catch (e) { /* unavailable */ }
    if (av === 'unavailable') { lmState = 'unavailable'; return; }
    if (av !== 'available' && !fromGesture) { lmState = 'downloadable'; return; }
    lmState = 'loading';
    try {
      lmBase = await LanguageModel.create({
        ...lmOpts(),
        initialPrompts: [{ role: 'system', content: lmSystem() }],
        monitor(m) {
          m.addEventListener('downloadprogress', e => {
            const box = $('.nds-ctx', pop); if (box) box.textContent = L('AIモデルをダウンロード中… ', 'Downloading the AI model… ') + Math.round(e.loaded * 100) + '%';
          });
        },
      });
      lmState = 'ready';
    } catch (e) {
      warnErr('[NDS] LanguageModel', e);
      lmState = 'downloadable';
    }
  }

  function renderContextError(box, err) {
    const ai = S.ai === 'claude' ? 'Claude' : S.ai === 'gemini' ? 'Gemini' : 'AI';
    const info = N.formatContextError(err, ai, isJa());
    box.innerHTML = esc(info.text) + (info.showSettings
      ? ` <button class="nds-ctx-opt">${esc(L('⚙ APIキー設定', '⚙ API settings'))}</button>`
      : '');
    if (popAnchor) placePop(popAnchor);
  }

  async function askContext(ctx, request) {
    const box = $('.nds-ctx', pop); if (!box) return;
    const key = ctxKey(ctx);
    const show = info => {
      ctx.ctxInfo = info; ctx.ctxMean = info.meaning;
      if (hoverCtx === ctx) { box.innerHTML = infoHtml(info); if (popAnchor) placePop(popAnchor); }
    };
    if (ctxStore[key]) return show(ctxStore[key].info);
    if (!request && !ctxCache.has(key)) { box.innerHTML = ''; return; }
    if (!alive()) {
      orphaned();
      renderContextError(box, new Error('extension reloaded'));
      return;
    }
    if (!S.ai) {
      if (lmState === 'unknown') await lmInit(false);
      if (hoverCtx !== ctx) return;
      if (lmState === 'unavailable') {
        if (request) renderContextError(box, new Error('nano unavailable'));
        else box.innerHTML = '';
        return;
      }
      if (lmState === 'downloadable') {
        box.innerHTML = L('文脈での意味を出すには <button class="nds-lm">AIモデルをダウンロード（数GB・無料）</button>', 'For the meaning in context, <button class="nds-lm">download the AI model (a few GB, free)</button>');
        return;
      }
      if (lmState === 'loading') { box.textContent = L('AIモデルを準備中…', 'Preparing the AI model…'); return; }
    }
    const ask = { claude: askClaude, gemini: askGemini }[S.ai] || askNano;
    if (!ctxCache.has(key)) ctxCache.set(key, ask(contextPrompt(ctx.cue, ctx.target)).then(info => { rememberCtx(key, info); return info; }));
    box.textContent = L('この文での使われ方：考え中…', 'Thinking about this line…');
    try {
      show(await ctxCache.get(key));
      if (request) recordHistory(ctx, ctx.ctxInfo);
    } catch (e) {
      warnErr('[NDS] context meaning', e);
      ctxCache.delete(key);
      if (hoverCtx === ctx) renderContextError(box, e);
    }
  }

  function contextPrompt(cue, target) {
    const k = S.cues.indexOf(cue), line = c => (c ? c.en.replace(/\n/g, ' ') : '');
    return N.contextPrompt(lang(), line(S.cues[k - 1]), line(cue), line(S.cues[k + 1]), target);
  }

  async function askNano(prompt) {
    if (!lmBase) { lmState = 'unavailable'; throw new Error('nano unavailable'); }
    let s = null;
    try {
      s = await lmBase.clone();
      return N.parseJsonLoose(await s.prompt(prompt, { responseConstraint: lmSchema() }));
    } catch (e) {
      lmState = 'unavailable';
      lmBase = null;
      throw new Error('nano unavailable: ' + String(e && e.message ? e.message : e));
    } finally {
      if (s) try { s.destroy(); } catch (_) { /* ignore */ }
    }
  }

  const viaBackground = (type, schema) => prompt =>
    sendBg({ type, system: lmSystem(), prompt, schema: schema() })
      .then(r => {
        if (!r || !r.ok) throw new Error((r && r.error) || 'no response');
        return N.parseJsonLoose(r.text);
      });
  const askClaude = viaBackground('claude', lmSchema);
  const askGemini = viaBackground('gemini', () => N.geminiSchema(lmSchema()));

  function infoHtml(info) {
    const row = (label, v) => (v ? `<div class="nds-ci"><span class="nds-cl">${label}</span>${v}</div>` : '');
    return `<div class="nds-cm"><span class="nds-kind">${L('この文で', 'In this line')}</span> <b>${esc(info.meaning)}</b></div>` +
      row(L('使われ方', 'Usage'), esc(info.usage)) +
      row(L('使える相手', 'Say it to'), audienceHtml(info)) +
      row(L('よく使う形', 'Pattern'), esc(info.pattern)) +
      row(L('例', 'Example'), info.example ? `${info.exampleTo ? `<span class="nds-to">&lt;${esc(toLabel(info.exampleTo))}&gt;</span> ` : ''}` +
        `${esc(info.example)}<div class="nds-cx">${esc(info.exampleJa || '')}</div>` : '');
  }
  function audienceHtml(info) {
    if (!info.toSuperior) return '';
    const mark = m => `<span class="nds-aud${m === '△' || m === '×' ? ' ng' : ''}">${esc(m)}</span>`;
    const [f, c, b] = L(['友人', '同僚', '目上'], ['friend ', 'colleague ', 'boss ']);
    return `${f}${mark(info.toFriend)} ${c}${mark(info.toColleague)} ${b}${mark(info.toSuperior)}`;
  }
  const audienceText = info => {
    if (!info || !info.toSuperior) return '';
    const [f, c, b] = L(['友人', '同僚', '目上'], ['friend ', 'colleague ', 'boss ']);
    return `${f}${info.toFriend} ${c}${info.toColleague} ${b}${info.toSuperior}`;
  };
  const toLabel = t => ({ friend: 'to a friend', colleague: 'to a colleague', boss: 'to your boss', anyone: 'to anyone' }[t] || t);

  // ---------- saved words ----------
  function renderSaved() {
    if (!S.saved.length) { savedBox.innerHTML = `<div class="nds-empty">${L('単語にカーソルを合わせて ☆ を押すと保存できます', 'Hover a word and press ☆ to save it')}</div>`; return; }
    savedBox.innerHTML = `<div class="nds-sbar">${S.saved.length}${L('件', ' words')} <button class="nds-csv">${L('Anki用CSVを保存', 'Save as Anki CSV')}</button></div>` +
      S.saved.map((s, k) => `<div class="nds-srow"><div><b>${esc(s.head)}</b> <span class="nds-sm">${esc(s.ctx || s.mean.split(' / ')[0])}</span></div>` +
        `<div class="nds-sc">${esc(s.context)}</div>` +
        (s.time != null ? `<button class="nds-go" data-k="${k}">▶ ${esc(s.title ? s.title + ' ' : '')}${fmt(s.time)}</button>` : '') +
        `<button class="nds-del" data-k="${k}" title="${L('削除', 'Delete')}">✕</button></div>`).join('');
  }
  savedBox.addEventListener('click', e => {
    if (e.target.closest('.nds-del')) { S.saved.splice(+e.target.dataset.k, 1); saveSaved(); renderSaved(); return; }
    const go = e.target.closest('.nds-go');
    if (go) return goToSaved(S.saved[+go.dataset.k]);
    if (e.target.closest('.nds-csv')) {
      const q = s => '"' + String(s).replace(/"/g, '""') + '"';
      const [inLine, usage, sayTo, pattern, example] = L(['この文で', '使われ方', '使える相手', 'よく使う形', '例'], ['In this line', 'Usage', 'Say it to', 'Pattern', 'Example']);
      const study = s => !s.info ? (s.ctx ? `${inLine}: ${s.ctx}<br><br>` : '') :
        `${inLine}: ${s.info.meaning}<br>${usage}: ${s.info.usage}<br>` +
        (audienceText(s.info) ? `${sayTo}: ${audienceText(s.info)}<br>` : '') +
        `${pattern}: ${s.info.pattern}<br>${example}: ${s.info.exampleTo ? `<${toLabel(s.info.exampleTo)}> ` : ''}${s.info.example} — ${s.info.exampleJa}<br><br>`;
      const csv = S.saved.map(s => [q(s.head), q(study(s) +
        s.mean.replace(/ \/ /g, '<br>') + '<br><br>' + s.context + (s.ja ? '<br>' + s.ja : ''))].join(',')).join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv' }));
      a.download = 'dual-subs-words.csv'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
  });

  function targetUrlForSaved(s) {
    const mid = String(s.movieId || '');
    if (mid.startsWith('yt:')) {
      const sec = Math.max(0, Math.floor((s.time || 0) / 1000));
      return { site: 'youtube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(mid.slice(3))}&t=${sec}s` };
    }
    if (mid.startsWith('pv:')) {
      return { site: 'prime', url: s.url || `https://www.amazon.co.jp/gp/video/detail/${encodeURIComponent(mid.slice(3))}` };
    }
    return { site: 'netflix', url: SITE === 'netflix' ? '/watch/' + mid : 'https://www.netflix.com/watch/' + mid };
  }

  function goToSaved(s) {
    if (!s || s.time == null) return;
    if (String(s.movieId) === S.movieId) {
      const k = S.cues.findIndex(c => c.start === s.time);
      if (k >= 0) seekToCue(k); else { S.pausedAt = -1; seek(Math.max(0, s.time - 300)); }
      const v = video(); if (v && v.paused) v.play();
      return;
    }
    if (!alive()) return orphaned();
    const dest = targetUrlForSaved(s);
    chrome.storage.local.set({ nds_pending_seek: { movieId: String(s.movieId), time: s.time, at: Date.now() } })
      .then(() => {
        if (dest.site === SITE) location.href = dest.url;
        else window.open(dest.url, '_blank', 'noopener');
      });
  }
  function checkPendingSeek(id) {
    if (!alive()) return;
    chrome.storage.local.get('nds_pending_seek', ({ nds_pending_seek: p }) => {
      if (!p || p.movieId !== id || Date.now() - p.at > 5 * 60 * 1000) return;
      chrome.storage.local.remove('nds_pending_seek');
      setTimeout(() => {
        const k = S.cues.findIndex(c => c.start === p.time);
        if (k >= 0) seekToCue(k); else seek(Math.max(0, p.time - 300));
      }, 1500);
    });
  }

  // ---------- history ----------
  const sceneKey = x => `${x.head}|${x.movieId}|${x.time}`;
  function recordHistory(ctx, info) {
    if (!alive() || !info) return;
    const e = {
      head: (ctx.phrase || ctx.word || {}).head || ctx.target, ctx: info.meaning, info,
      context: ctx.cue.en.replace(/\n/g, ' '), ja: (ctx.cue.ja || '').replace(/\n/g, ' '), ...around(ctx.cue),
      movieId: S.movieId, site: SITE, url: location.href, title: S.title || '', time: ctx.cue.start, at: Date.now(),
    };
    chrome.storage.local.get('nds_history', ({ nds_history: h = [] }) => {
      S.hist = [e, ...h.filter(x => sceneKey(x) !== sceneKey(e))].slice(0, 20000);
      chrome.storage.local.set({ nds_history: S.hist });
      updateDueBadge();
    });
  }
  function around(cue) {
    const k = S.cues.indexOf(cue), p = S.cues[k - 1], n = S.cues[k + 1];
    const line = (c, f) => (c ? (c[f] || '').replace(/\n/g, ' ') : '');
    return { prevEn: line(p, 'en'), prevJa: line(p, 'ja'), nextEn: line(n, 'en'), nextJa: line(n, 'ja') };
  }
  let history = [];
  function renderHistory() {
    if (!alive()) return;
    chrome.storage.local.get('nds_history', ({ nds_history: h = [] }) => {
      history = h;
      if (!h.length) { histBox.innerHTML = `<div class="nds-empty">${L('単語をクリックしてAIの解説を出すと、ここに残ります', 'Words you click for an AI explanation are kept here')}</div>`; return; }
      const starred = new Set(S.saved.map(sceneKey));
      histBox.innerHTML = `<div class="nds-sbar">${h.length}${L('件（クリックして調べた単語）', ' words you clicked')}</div>` +
        h.slice(0, 300).map((x, k) => `<div class="nds-srow"><div><b>${esc(x.head)}</b> <span class="nds-sm">${esc(x.ctx || '')}</span></div>` +
          `<div class="nds-sc">${esc(x.context)}</div>` +
          `<button class="nds-go" data-k="${k}">▶ ${esc(x.title ? x.title + ' ' : '')}${fmt(x.time)}</button>` +
          `<button class="nds-hstar${starred.has(sceneKey(x)) ? ' on' : ''}" data-k="${k}" title="${L('☆ 保存して復習に入れる', '☆ Save it for review')}">${starred.has(sceneKey(x)) ? '★' : '☆'}</button></div>`).join('');
    });
  }
  histBox.addEventListener('click', e => {
    const go = e.target.closest('.nds-go');
    if (go) return goToSaved(history[+go.dataset.k]);
    const st = e.target.closest('.nds-hstar');
    if (!st || st.classList.contains('on')) return;
    const x = history[+st.dataset.k];
    const w = isJa() && S.dict && N.lookupWord(S.dict, x.head.split(' ')[0]);
    S.saved.unshift({
      head: x.head, mean: (x.head.includes(' ') ? '' : w && w.mean) || x.ctx || '', ctx: x.ctx, info: x.info,
      context: x.context, ja: x.ja, prevEn: x.prevEn, prevJa: x.prevJa, nextEn: x.nextEn, nextJa: x.nextJa,
      movieId: x.movieId, site: x.site, url: x.url, title: x.title, time: x.time, at: Date.now(),
    });
    saveSaved();
    st.textContent = '★'; st.classList.add('on');
  });

  // ---------- review quiz ----------
  const QUIZ_DAYS = [0, 1, 3, 7, 21];
  const wordRe = (head, flags) => new RegExp(`\\b(${head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\b`, flags);
  const meaningOf = s => s.ctx || (s.info && s.info.meaning) || (s.mean || '').split(' / ')[0];
  const shuffle = a => a.map(x => [Math.random(), x]).sort((p, q) => p[0] - q[0]).map(x => x[1]);
  const plain = t => (t || '').replace(/^-\s*/, '').replace(/ -/g, ' / ');
  let srs = {};
  const srsOf = x => (x.fromHist ? srs[sceneKey(x)] || {} : x);
  function quizPool() {
    const saved = S.saved.map(x => x);
    if (S.settings.quizPool !== 'all') return saved;
    const have = new Set(saved.map(sceneKey));
    return saved.concat((S.hist || []).filter(x => !have.has(sceneKey(x))).map(x => ({ ...x, fromHist: true })));
  }
  const isDue = x => (srsOf(x).due || 0) <= Date.now();
  function updateDueBadge() {
    const n = quizPool().filter(isDue).length;
    $('.nds-due', panel).textContent = n ? ` ${n}` : '';
  }
  function grade(x, ok) {
    const r = srsOf(x);
    const box = ok ? Math.min((r.box || 0) + 1, QUIZ_DAYS.length - 1) : 0;
    const due = Date.now() + QUIZ_DAYS[box] * 86400000;
    if (x.fromHist) { srs[sceneKey(x)] = { box, due }; if (alive()) chrome.storage.local.set({ nds_quiz_srs: srs }); updateDueBadge(); }
    else { x.box = box; x.due = due; saveSaved(); }
  }
  const cueIndexOf = x => (String(x.movieId) === S.movieId ? S.cues.findIndex(c => c.start === x.time) : -1);
  if (alive()) chrome.storage.local.get(['nds_quiz_srs', 'nds_history'], r => { srs = r.nds_quiz_srs || {}; S.hist = r.nds_history || []; updateDueBadge(); });

  let quiz = null;
  function nextQuiz(all) {
    S.playUntil = 0; root.classList.remove('nds-listening');
    const everything = quizPool();
    const head = `<div class="nds-qtop">${L('出題', 'From')} <select class="nds-qpool"><option value="saved">${L('☆ 保存した単語', '☆ saved words')}</option>` +
      `<option value="all">${L('調べた単語すべて', 'every word looked up')}</option></select></div>`;
    const pool = all ? everything : everything.filter(isDue);
    if (!everything.length) { quizBox.innerHTML = head + `<div class="nds-empty">${L('単語を ☆ で保存するか、クリックして調べると、ここで復習できます', 'Save words with ☆ or click them to look them up, and review them here')}</div>`; return setPoolSelect(); }
    if (!pool.length) {
      quizBox.innerHTML = head + `<div class="nds-empty">${L('今日の復習は終わりです 🎉', 'Done for today 🎉')}<br><button class="nds-qall">${L('全部から出題する', 'Quiz me on everything')}</button></div>`;
      return setPoolSelect();
    }
    const s = pool.slice().sort((a, b) => (srsOf(a).due || 0) - (srsOf(b).due || 0))[Math.floor(Math.random() * Math.min(3, pool.length))];
    const others = shuffle(everything.filter(x => x !== s && x.head !== s.head));
    const kinds = [];
    if (cueIndexOf(s) >= 0) kinds.push('listen', 'listen');
    if (s.ja) kinds.push('ja2en', 'ja2en');
    if (others.length >= 3) kinds.push('meaning');
    if (others.length >= 3 && s.context && !s.head.includes(' ') && wordRe(s.head, 'i').test(s.context)) kinds.push('blank');
    const kind = kinds.length ? kinds[Math.floor(Math.random() * kinds.length)] : 'card';
    const choices = kind === 'meaning' || kind === 'blank' ? shuffle([s, ...others.slice(0, 3)]) : null;
    quiz = { s, kind, choices, answered: false, all };
    const line = esc(plain(s.context));
    const q = {
      blank: `<div class="nds-qq">${L('空欄に入る語は？', 'Which word fills the blank?')}</div><div class="nds-ql">${line.replace(wordRe(s.head, 'i'), '<b>＿＿＿</b>')}</div>`,
      meaning: `<div class="nds-qq">${L(`この文での <b>${esc(s.head)}</b> の意味は？`, `What does <b>${esc(s.head)}</b> mean here?`)}</div><div class="nds-ql">${line.replace(wordRe(s.head, 'i'), '<b>$1</b>')}</div>`,
      ja2en: `<div class="nds-qq">${L('英語で言ってみよう（頭の中か声に出して）', 'Say it in English (in your head or out loud)')}</div><div class="nds-ql">${esc(s.ja)}</div>` +
        `<div class="nds-cx">${L(`ヒント：「${esc(meaningOf(s))}」にあたる語句を使う`, `Hint: use the phrase for “${esc(meaningOf(s))}”`)}</div>`,
      listen: `<div class="nds-qq">${L('🎧 聞き取り：前後の文も流します。何と言ったか思い出してから答えを見よう（字幕は隠れます）', '🎧 Listening: the lines around it play too. Recall what was said, then check (subtitles are hidden)')}</div>` +
        `<div class="nds-qbtns"><button class="nds-qplay">${L('▶ 再生', '▶ Play')}</button></div>`,
      card: `<div class="nds-qq">${L(`<b>${esc(s.head)}</b> の意味は？`, `What does <b>${esc(s.head)}</b> mean?`)}</div><div class="nds-ql">${line}</div>`,
    }[kind];
    quizBox.innerHTML = head + `<div class="nds-qcard">${q}` +
      (choices
        ? `<div class="nds-qch">${choices.map((c, i) => `<button class="nds-qc" data-i="${i}">${esc(kind === 'blank' ? c.head : meaningOf(c))}</button>`).join('')}</div>`
        : `<button class="nds-qshow">${L('答えを見る', 'Show the answer')}</button>`) +
      '<div class="nds-qa" hidden></div></div>';
    setPoolSelect();
    if (kind === 'listen') playScene(s);
  }
  function setPoolSelect() { const sel = $('.nds-qpool', quizBox); if (sel) sel.value = S.settings.quizPool === 'all' ? 'all' : 'saved'; }

  function playScene(x) {
    const k = cueIndexOf(x); if (k < 0) return;
    const from = Math.max(0, k - 1), to = Math.min(S.cues.length - 1, k + 1);
    root.classList.add('nds-listening');
    seekToCue(from);
    S.playUntil = S.cues[to].end + 300;
    const v = video(); if (v && v.paused) v.play();
  }

  function answerQuiz(correct) {
    const { s, kind } = quiz;
    quiz.answered = true;
    S.playUntil = 0; root.classList.remove('nds-listening');
    if (correct !== null) grade(s, correct);
    const info = s.info;
    const hl = t => esc(plain(t)).replace(wordRe(s.head, 'i'), '<b>$1</b>');
    if (!s.prevEn && !s.nextEn) {
      const k = cueIndexOf(s), line = (c, f) => (c ? (c[f] || '').replace(/\n/g, ' ') : '');
      if (k >= 0) Object.assign(s, { prevEn: line(S.cues[k - 1], 'en'), prevJa: line(S.cues[k - 1], 'ja'), nextEn: line(S.cues[k + 1], 'en'), nextJa: line(S.cues[k + 1], 'ja') });
    }
    const scene = kind === 'listen' || kind === 'ja2en'
      ? `<div class="nds-qscene">${s.prevEn && kind === 'listen' ? `<div class="nds-qs">${esc(plain(s.prevEn))}<div class="nds-cx">${esc(s.prevJa || '')}</div></div>` : ''}` +
        `<div class="nds-qs main">${hl(s.context)}<div class="nds-cx">${esc(s.ja || '')}</div></div>` +
        `${s.nextEn && kind === 'listen' ? `<div class="nds-qs">${esc(plain(s.nextEn))}<div class="nds-cx">${esc(s.nextJa || '')}</div></div>` : ''}</div>`
      : '';
    const a = $('.nds-qa', quizBox);
    a.hidden = false;
    a.innerHTML = (correct === null ? '' : `<div class="${correct ? 'nds-ok' : 'nds-ng'}">${correct ? L('正解！', 'Correct!') : L('残念…', 'Not quite…')}</div>`) + scene +
      `<div><b>${esc(s.head)}</b>${L('：', ': ')}${esc(meaningOf(s))}</div>` +
      (info ? `<div class="nds-ci"><span class="nds-cl">${L('使われ方', 'Usage')}</span>${esc(info.usage)}</div>` +
        (info.toSuperior ? `<div class="nds-ci"><span class="nds-cl">${L('使える相手', 'Say it to')}</span>${audienceHtml(info)}</div>` : '') +
        `<div class="nds-ci"><span class="nds-cl">${L('例', 'Example')}</span>${info.exampleTo ? `<span class="nds-to">&lt;${esc(toLabel(info.exampleTo))}&gt;</span> ` : ''}${esc(info.example)}<div class="nds-cx">${esc(info.exampleJa)}</div></div>` : '') +
      (s.ja && !scene ? `<div class="nds-ci"><span class="nds-cl">${L('訳', 'Translation')}</span>${esc(s.ja)}</div>` : '') +
      `<div class="nds-qbtns">${kind === 'listen' ? `<button class="nds-qplay">${L('▶ もう一度聞く', '▶ Listen again')}</button>` : s.time != null ? `<button class="nds-qgo">${L('▶ この場面を見る', '▶ Watch the scene')}</button>` : ''}` +
      (correct === null ? `<button class="nds-qself" data-ok="1">${kind === 'card' ? L('覚えてた', 'I knew it') : kind === 'listen' ? L('聞き取れた', 'I got it') : L('言えた', 'I said it')}</button>` +
        `<button class="nds-qself" data-ok="0">${kind === 'card' ? L('忘れてた', 'I forgot') : kind === 'listen' ? L('聞き取れなかった', "I didn't catch it") : L('言えなかった', "I couldn't")}</button>` : '') +
      `<button class="nds-qnext">${L('次へ', 'Next')}</button></div>`;
  }
  quizBox.addEventListener('change', e => {
    if (!e.target.closest('.nds-qpool')) return;
    S.settings.quizPool = e.target.value; saveSettings(); updateDueBadge(); nextQuiz(false);
  });
  quizBox.addEventListener('click', e => {
    const t = e.target;
    if (t.closest('.nds-qpool')) return;
    if (t.closest('.nds-qall')) return nextQuiz(true);
    if (!quiz) return;
    if (t.closest('.nds-qnext')) return nextQuiz(quiz.all);
    if (t.closest('.nds-qplay')) {
      const shown = quiz.answered; playScene(quiz.s); if (shown) root.classList.remove('nds-listening'); return;
    }
    if (t.closest('.nds-qgo')) return goToSaved(quiz.s);
    if (t.closest('.nds-qshow')) return answerQuiz(null);
    const self = t.closest('.nds-qself');
    if (self) { grade(quiz.s, self.dataset.ok === '1'); return nextQuiz(quiz.all); }
    const c = t.closest('.nds-qc');
    if (c && !quiz.answered) {
      const ok = quiz.choices[+c.dataset.i] === quiz.s;
      quizBox.querySelectorAll('.nds-qc').forEach((b, i) => {
        b.disabled = true;
        if (quiz.choices[i] === quiz.s) b.classList.add('nds-right');
      });
      if (!ok) c.classList.add('nds-wrong');
      answerQuiz(ok);
    }
  });

  // ---------- keyboard shortcuts ----------
  const onKeyDown = e => {
    if (destroyed || !watchId()) return;
    const key = N.resolveShortcut(e);
    if (!key) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (key === 'en') return toggleEn();
    if (key === 'p') return togglePanel();
    if (key === 'j') return root.classList.toggle('nds-reveal');
    if (key === 'q') { S.settings.autoPause = !S.settings.autoPause; saveSettings(); applySettings(); flash(S.settings.autoPause ? L('自動一時停止 ON', 'Pause after each line: ON') : L('自動一時停止 OFF', 'Pause after each line: OFF')); return; }
    if (key === 'offMinus') return adjustOffset(-100);
    if (key === 'offPlus') return adjustOffset(100);
    if (!S.cues.length) return;
    const t = nowMs(), cur = S.idx >= 0 ? S.idx : Math.max(0, currentIndex(t));
    const v = video();
    if (key === 'r') { setRepeat(S.repeat >= 0 ? -1 : cur); if (v && v.paused) v.play(); return; }
    let target = cur;
    if (key === 'prev') target = (S.cues[cur] && t - S.cues[cur].start > 1500) ? cur : Math.max(0, cur - 1);
    if (key === 'next') target = Math.min(S.cues.length - 1, cur + 1);
    seekToCue(target);
    if (v && v.paused) v.play();
  };
  window.addEventListener('keydown', onKeyDown, true);

  function onTeardown(ev) {
    if (ev && ev.detail && ev.detail.by === instanceId) return;
    teardownInstance(true);
  }
  document.addEventListener('nds:teardown', onTeardown);

  function teardownInstance(removeUi) {
    if (removeUi) {
      try { root.remove(); } catch (e) { /* ignore */ }
    }
    if (destroyed) return;
    destroyed = true;
    if (mainTickId !== null) { clearInterval(mainTickId); mainTickId = null; }
    clearTimeout(fallbackTimer);
    clearTimeout(scrollPumpTimer);
    clearTimeout(hideTimer);
    clearTimeout(ctxSaveTimer);
    if (ytControlsObs) { ytControlsObs.disconnect(); ytControlsObs = null; }
    if (ytResizeObs) { ytResizeObs.disconnect(); ytResizeObs = null; }
    if (domModeObs) { domModeObs.disconnect(); domModeObs = null; }
    window.removeEventListener('message', onPageFetchMsg);
    window.removeEventListener('message', onInjectMsg);
    window.removeEventListener('resize', syncSubViewport);
    window.removeEventListener('scroll', syncSubViewport);
    window.removeEventListener('dragenter', onDragEnter);
    window.removeEventListener('dragover', onDragOver);
    window.removeEventListener('dragleave', onDragLeave);
    window.removeEventListener('drop', onDrop);
    window.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('fullscreenchange', onFullscreenChange);
    document.removeEventListener('nds:teardown', onTeardown);
    try { chrome.storage.onChanged.removeListener(onStorageChange); } catch (e) { /* ignore */ }
  }

  function seekToCue(k) {
    const c = S.cues[k]; if (!c) return;
    S.pausedAt = -1;
    S.hold = { idx: k, until: Date.now() + 1500 };
    if (S.repeat >= 0) S.repeat = k;
    seek(c.start);
  }
  function setRepeat(k) {
    S.repeat = k;
    root.classList.toggle('nds-repeating', k >= 0);
    flash(k >= 0 ? L('この文をリピート（R でやめる）', 'Repeating this line (R to stop)') : L('リピート OFF', 'Repeat: OFF'));
  }

  function flash(msg) {
    const f = document.createElement('div'); f.className = 'nds-flash'; f.textContent = msg;
    root.appendChild(f); setTimeout(() => f.remove(), 1200);
  }

  chrome.storage.local.get(['nds_settings', 'nds_saved', 'nds_ai'], r => {
    if (destroyed) return;
    const saved = r.nds_settings || {};
    Object.assign(S.settings, saved);
    // showEn is session-only: always start ON on fresh page/video load and clean up any legacy stored false
    if ('showEn' in S.settings) {
      delete S.settings.showEn;
      saveSettings();
    }
    S.showEn = true;
    // Upgrade legacy default subBackdrop:'none' once to 'semi' for clear readability over white video frames
    if (!saved.subBackdropV2) {
      S.settings.subBackdrop = saved.subBackdrop === 'opaque' ? 'opaque' : 'semi';
      S.settings.subBackdropV2 = true;
      saveSettings();
    }
    if (typeof saved.hideYoutube !== 'boolean') S.settings.hideYoutube = true;
    if (!saved.lang) S.settings.lang = N.guessLang(navigator.language);
    if (!saved.jaMode) S.settings.jaMode = saved.jaOfficial ? 'official' : 'literal';
    S.saved = r.nds_saved || [];
    refreshSavedWords();
    setAi(r.nds_ai);
    applyUiLang();
    applySettings(); applyJaMode();
    // Ask an already-installed MAIN-world inject.js (e.g. after extension reload) to re-emit tracks/subtitles immediately
    window.postMessage({ __nds: 'rescan' }, '*');
  });
  if (watchId()) mount();
  applySettings();
})();
