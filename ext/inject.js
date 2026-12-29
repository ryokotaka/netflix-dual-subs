// Runs in the page's own JavaScript world (MAIN) at document_start.
// Dispatches by site (Netflix, YouTube, Amazon Prime Video):
// 1) Reads or observes subtitle track URLs/bodies and posts them to content.js.
// 2) Seeks the active video player on request.
// 3) Performs same-origin page fetches when needed (e.g. YouTube timedtext with cookies).
(function () {
  'use strict';

  // Idempotent guard: when the extension reloads and re-injects into an already-open tab,
  // do not double-wrap fetch/XHR or duplicate intervals — just re-emit tracks/subtitles.
  if (window.__ndsInjectInstalled) {
    try { if (typeof window.__ndsRescan === 'function') window.__ndsRescan(); } catch (e) { /* ignore */ }
    return;
  }
  window.__ndsInjectInstalled = true;

  const host = location.hostname.toLowerCase();
  const isNetflix = host === 'netflix.com' || host.endsWith('.netflix.com');
  const isYouTube = host === 'youtube.com' || host.endsWith('.youtube.com');
  const isPrime = host === 'primevideo.com' || host.endsWith('.primevideo.com') ||
    host === 'amazon.co.jp' || host.endsWith('.amazon.co.jp') ||
    host === 'amazon.com' || host.endsWith('.amazon.com');

  // Shared helper: fetch inside the page's MAIN world (preserves page cookies / headers)
  function listenPageFetch() {
    window.addEventListener('message', async ev => {
      if (ev.source !== window || !ev.data || ev.data.__nds !== 'page_fetch') return;
      const { reqId, url } = ev.data;
      try {
        const r = await fetch(url, { credentials: 'same-origin' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const text = await r.text();
        window.postMessage({ __nds: 'page_fetch_res', reqId, ok: true, text }, '*');
      } catch (e) {
        window.postMessage({ __nds: 'page_fetch_res', reqId, ok: false, error: String(e) }, '*');
      }
    });
  }

  function urlOfFetchArg(arg) {
    if (typeof arg === 'string') return arg;
    if (arg && typeof arg.url === 'string') return arg.url;
    if (arg && typeof arg.href === 'string') return arg.href;
    return '';
  }

  // Safely read XHR response text across all responseType values (YouTube & Prime Video
  // frequently use responseType = 'arraybuffer' or 'json' for subtitle tracks).
  function readXhrText(xhr, cb) {
    try {
      const rt = xhr.responseType || '';
      if (rt === '' || rt === 'text') {
        if (typeof xhr.responseText === 'string' && xhr.responseText) cb(xhr.responseText);
      } else if (rt === 'arraybuffer' && xhr.response) {
        const text = new TextDecoder('utf-8').decode(new Uint8Array(xhr.response));
        if (text) cb(text);
      } else if (rt === 'json' && xhr.response != null) {
        cb(JSON.stringify(xhr.response));
      } else if (rt === 'blob' && xhr.response && typeof xhr.response.text === 'function') {
        xhr.response.text().then(t => { if (t) cb(t); }).catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  function findActiveVideo(selectors) {
    for (const sel of selectors) {
      const els = document.querySelectorAll(sel);
      let best = null, bestArea = -1;
      for (const v of els) {
        const r = v.getBoundingClientRect();
        const area = r.width * r.height;
        if (area > bestArea && (v.currentSrc || v.readyState > 0 || area > 10000)) {
          best = v; bestArea = area;
        }
      }
      if (best) return best;
    }
    return document.querySelector('video');
  }

  // ==================== NETFLIX ====================
  if (isNetflix) {
    // Read the parsed manifest from the player's own state: find the segment whose
    // movieId is the current /watch/ id and take its parsedManifest.timedTextTrackList.
    function findSegment(root, movieId) {
      const seen = new Set(), queue = [[root, 0]];
      while (queue.length && seen.size < 20000) {
        const [o, d] = queue.shift();
        if (!o || typeof o !== 'object' || seen.has(o) || o instanceof Node || o === window) continue;
        seen.add(o);
        if (String(o.movieId) === movieId && o.parsedManifest && Array.isArray(o.parsedManifest.timedTextTrackList)) return o;
        if (d >= 12) continue;
        let keys; try { keys = Object.keys(o); } catch (e) { continue; }
        for (const k of keys.slice(0, 400)) { try { queue.push([o[k], d + 1]); } catch (e) { /* getter threw */ } }
      }
      return null;
    }

    let sent = { id: '', n: 0, tries: 0 };
    function scanNetflixTracks() {
      const m = location.pathname.match(/\/watch\/(\d+)/);
      if (!m) return;
      if (!document.querySelector('video')) return;
      if (sent.id !== m[1]) sent = { id: m[1], n: 0, tries: 0 };
      if (++sent.tries > 60) return;
      try {
        const seg = findSegment(window.netflix.appContext.state.playerApp.getState().videoPlayer, m[1]);
        if (!seg) return;
        const tracks = seg.parsedManifest.timedTextTrackList
          .filter(t => !t.none && !t.isImageBased && t.profile && t.urls && t.urls.length)
          .map(t => ({
            lang: t.bcp47 || '',
            label: t.displayName || '',
            type: String(t.rawTrackType || '').toLowerCase(),
            forced: !!t.forced,
            urls: { [t.profile]: t.urls[0].url },
          }));
        if (tracks.length <= sent.n) return;
        sent.n = tracks.length;
        console.log('[NDS] tracks', m[1], tracks.filter(t => /^(en|ja)/i.test(t.lang)).map(t => `${t.lang}/${t.type}${t.forced ? '/forced' : ''}`).join(' '));
        window.postMessage({ __nds: 'tracks', site: 'netflix', movieId: m[1], tracks }, '*');
      } catch (e) { /* player not ready yet */ }
    }
    setInterval(scanNetflixTracks, 1000);
    window.__ndsRescan = () => { sent = { id: '', n: 0, tries: 0 }; scanNetflixTracks(); };

    function nfPlayer() {
      try {
        const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
        const ids = vp.getAllPlayerSessionIds();
        return vp.getVideoPlayerBySessionId(ids[ids.length - 1]);
      } catch (e) { return null; }
    }

    window.addEventListener('message', ev => {
      if (ev.source !== window || !ev.data) return;
      if (ev.data.__nds === 'rescan') { window.__ndsRescan(); return; }
      if (ev.data.__nds !== 'seek') return;
      const p = nfPlayer();
      if (p) p.seek(Math.max(0, Math.round(ev.data.ms)));
    });
    return;
  }

  // ==================== YOUTUBE ====================
  if (isYouTube) {
    listenPageFetch();

    function ytVideoId() {
      try {
        const u = new URL(location.href);
        if (u.pathname === '/watch') return u.searchParams.get('v');
        const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/);
        return m ? m[1] : null;
      } catch (e) { return null; }
    }

    function addUrlParam(url, key, val) {
      try {
        const u = new URL(url, location.origin);
        u.searchParams.set(key, val);
        return u.toString();
      } catch (e) { return url; }
    }

    const recentTimedtext = [];
    const fetchedEnDerived = new Set();

    function stripTlangUrl(rawUrl) {
      try {
        const u = new URL(rawUrl, location.origin);
        u.searchParams.delete('tlang');
        if (!u.searchParams.get('fmt')) u.searchParams.set('fmt', 'json3');
        return u.toString();
      } catch (e) { return ''; }
    }

    function buildEnglishPotUrlFromBase(enBaseUrl, donorUrl) {
      try {
        const enU = new URL(enBaseUrl, location.origin);
        const srcU = new URL(donorUrl, location.origin);
        enU.searchParams.delete('tlang');
        for (const p of ['pot', 'potc', 'c', 'cver', 'cplayer', 'cbr', 'cbrver', 'cos', 'cosver', 'cplatform', 'xorb', 'xobt', 'xovt']) {
          const val = srcU.searchParams.get(p);
          if (val && !enU.searchParams.has(p)) enU.searchParams.set(p, val);
        }
        enU.searchParams.set('fmt', 'json3');
        return enU.toString();
      } catch (e) { return ''; }
    }

    async function fetchDerivedEnglish(enUrl) {
      if (!enUrl || fetchedEnDerived.has(enUrl)) return false;
      fetchedEnDerived.add(enUrl);
      if (fetchedEnDerived.size > 50) fetchedEnDerived.clear();
      try {
        const r = await origFetch.call(window, enUrl, { credentials: 'same-origin' });
        if (r && r.ok) {
          const text = await r.text();
          if (text && text.trim()) {
            emitTimedtext(enUrl, text, true);
            return true;
          }
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    function emitTimedtext(url, body, fromDerived) {
      if (!body || !body.trim()) return;
      try {
        const u = new URL(url, location.origin);
        const videoId = u.searchParams.get('v') || ytVideoId() || '';
        const lang = (u.searchParams.get('lang') || '').trim();
        const kind = (u.searchParams.get('kind') || '').trim();
        const tlang = (u.searchParams.get('tlang') || '').trim();
        const msg = { __nds: 'yt_timedtext', videoId, movieId: videoId ? 'yt:' + videoId : '', url: u.toString(), lang, kind, tlang, body };
        recentTimedtext.push(msg);
        if (recentTimedtext.length > 10) recentTimedtext.shift();
        window.postMessage(msg, '*');

        // If YouTube requested auto-translated captions (e.g. lang=en&tlang=ja), tlang is NOT signed
        // in sparams: immediately fetch the same signed URL with tlang removed to get real English!
        if (!fromDerived && /^en(?:$|[-_])/i.test(lang) && tlang && !/^en(?:$|[-_])/i.test(tlang)) {
          fetchDerivedEnglish(stripTlangUrl(u.toString()));
        } else if (!fromDerived && !/^en(?:$|[-_])/i.test(lang) && u.searchParams.get('pot')) {
          // User had a manual non-English track (e.g. lang=ja) selected: transfer pot/client params
          // onto the English track's baseUrl from playerResponse to fetch real English immediately.
          const pr = getYtPlayerResponse(videoId);
          const rawTracks = (pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
          const enCands = rawTracks.filter(t => t && t.baseUrl && /^en(?:$|[-_])/i.test(t.languageCode || ''));
          enCands.sort((a, b) => (a.kind === 'asr' ? 1 : 0) - (b.kind === 'asr' ? 1 : 0));
          if (enCands[0]) fetchDerivedEnglish(buildEnglishPotUrlFromBase(enCands[0].baseUrl, u.toString()));
        }
      } catch (e) { /* ignore */ }
    }

    // Read-only observer for YouTube's own /api/timedtext fetches (includes any POToken)
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const url = urlOfFetchArg(args[0]);
        const p = origFetch.apply(this, args);
        if (url && url.includes('/api/timedtext')) {
          p.then(r => { if (r && r.ok) r.clone().text().then(body => emitTimedtext(url, body)).catch(() => {}); }).catch(() => {});
        }
        return p;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__ndsUrl = typeof url === 'string' ? url : String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      if (this.__ndsUrl && this.__ndsUrl.includes('/api/timedtext')) {
        const reqUrl = this.__ndsUrl;
        this.addEventListener('load', () => {
          if (this.status >= 200 && this.status < 300) {
            readXhrText(this, body => emitTimedtext(reqUrl, body));
          }
        });
      }
      return origSend.apply(this, args);
    };

    function getYtPlayerResponse(vid) {
      const mp = document.getElementById('movie_player');
      try {
        if (mp && typeof mp.getPlayerResponse === 'function') {
          const pr = mp.getPlayerResponse();
          if (pr && pr.videoDetails && pr.videoDetails.videoId === vid) return pr;
        }
      } catch (e) { /* ignore */ }
      try {
        const pr = window.ytInitialPlayerResponse;
        if (pr && pr.videoDetails && pr.videoDetails.videoId === vid) return pr;
      } catch (e) { /* ignore */ }
      return null;
    }

    let ytSent = { id: '', sig: '', tries: 0 };
    function scanYtTracks(force) {
      const vid = ytVideoId();
      if (!vid) return;
      if (ytSent.id !== vid) ytSent = { id: vid, sig: '', tries: 0 };
      if (!force && ++ytSent.tries > 45) return;
      const pr = getYtPlayerResponse(vid);
      if (!pr) return;
      const rawTracks = (pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
      const tracks = rawTracks.filter(t => t && t.baseUrl).map(t => ({
        lang: t.languageCode || '',
        label: (t.name && (t.name.simpleText || (t.name.runs && t.name.runs.map(r => r.text).join('')))) || t.languageCode || '',
        type: t.kind === 'asr' ? 'asr' : 'subtitles',
        kind: t.kind || '',
        isAsr: t.kind === 'asr',
        forced: false,
        isTranslatable: !!t.isTranslatable,
        urls: {
          json3: addUrlParam(t.baseUrl, 'fmt', 'json3'),
          xml: t.baseUrl,
        },
      }));
      const sig = vid + ':' + tracks.map(t => t.lang + '/' + t.type).join(',');
      if (!force && sig === ytSent.sig) return;
      ytSent.sig = sig;
      const title = (pr.videoDetails && pr.videoDetails.title) || '';
      console.log('[NDS] yt tracks', vid, tracks.map(t => `${t.lang}/${t.type}`).join(' ') || '(none)');
      window.postMessage({ __nds: 'tracks', site: 'youtube', movieId: 'yt:' + vid, title, tracks }, '*');
    }

    window.addEventListener('yt-navigate-finish', () => { ytSent = { id: '', sig: '', tries: 0 }; setTimeout(() => scanYtTracks(true), 250); });
    window.addEventListener('yt-page-data-updated', () => setTimeout(() => scanYtTracks(false), 300));
    window.addEventListener('popstate', () => { ytSent = { id: '', sig: '', tries: 0 }; setTimeout(() => scanYtTracks(true), 250); });
    setInterval(() => scanYtTracks(false), 1000);
    window.__ndsRescan = () => {
      ytSent = { id: '', sig: '', tries: 0 };
      scanYtTracks(true);
      const vid = ytVideoId() || '';
      for (const msg of recentTimedtext) {
        if (!vid || msg.videoId === vid) window.postMessage(msg, '*');
      }
    };

    // Gently ask YouTube's player to load an English caption track when direct timedtext
    // fetch returns empty (so YouTube fetches timedtext with its own POToken and our
    // read-only observer catches it while native captions stay hidden via CSS).
    function selectYtCaptionTrack(pref) {
      const mp = document.getElementById('movie_player');
      if (!mp) return false;
      try {
        if (typeof mp.loadModule === 'function') mp.loadModule('captions');
        const list = typeof mp.getOption === 'function' ? mp.getOption('captions', 'tracklist') : null;
        if (Array.isArray(list) && list.length) {
          const cands = list.filter(t => String(t.languageCode || '').toLowerCase().startsWith(pref));
          cands.sort((a, b) => (a.kind === 'asr' ? 1 : 0) - (b.kind === 'asr' ? 1 : 0));
          const pick = cands[0];
          if (pick && typeof mp.setOption === 'function') {
            // Clear any active YouTube auto-translation (e.g. Japanese) so English captions stream cleanly
            const cleanTrack = { ...pick };
            delete cleanTrack.translationLanguage;
            mp.setOption('captions', 'track', cleanTrack);
            return true;
          }
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    async function fetchPerfTimedtext(vid, pref) {
      try {
        const entries = performance.getEntriesByType('resource')
          .map(e => e.name)
          .filter(u => u && u.includes('/api/timedtext') && (!vid || u.includes('v=' + vid)));
        // Prioritize URLs that carry YouTube's POToken (pot=) and are newest
        const ordered = entries.filter(u => u.includes('pot=')).reverse()
          .concat(entries.filter(u => !u.includes('pot=')).reverse());
        for (const url of ordered) {
          const u = new URL(url, location.origin);
          const lg = (u.searchParams.get('lang') || '').toLowerCase();
          const tlang = (u.searchParams.get('tlang') || '').toLowerCase();
          // If YouTube already fetched lang=en&tlang=ja&pot=..., strip tlang to fetch real English!
          let targetUrl = url;
          if (pref && lg.startsWith(pref) && tlang && !tlang.startsWith(pref)) {
            targetUrl = stripTlangUrl(url);
          } else if (tlang && (!pref || !tlang.startsWith(pref))) {
            continue;
          } else if (pref && lg && !lg.startsWith(pref)) {
            continue;
          }
          const r = await origFetch.call(window, targetUrl, { credentials: 'same-origin' });
          if (r && r.ok) {
            const text = await r.text();
            if (text && text.trim()) { emitTimedtext(targetUrl, text, true); return true; }
          }
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    window.addEventListener('message', async ev => {
      if (ev.source !== window || !ev.data) return;
      if (ev.data.__nds === 'rescan') { window.__ndsRescan(); return; }
      if (ev.data.__nds === 'yt_trigger_captions') {
        const pref = (ev.data.lang || 'en').toLowerCase();
        const vid = ytVideoId() || '';
        // 1) Replay any already-captured timedtext body for this video
        const hit = recentTimedtext.slice().reverse().find(x => (!vid || x.videoId === vid) && (!x.tlang) && x.lang.toLowerCase().startsWith(pref));
        if (hit) { window.postMessage(hit, '*'); return; }
        // 2) Re-fetch any timedtext URL (already carrying POToken) from PerformanceResourceTiming
        if (await fetchPerfTimedtext(vid, pref)) return;
        // 3) Activate captions on #movie_player so YouTube fetches timedtext with its own POToken
        const btn = document.querySelector('.ytp-subtitles-button');
        if (btn && btn.getAttribute('aria-pressed') === 'false') {
          try { btn.click(); } catch (e) { /* ignore */ }
        }
        if (!selectYtCaptionTrack(pref)) {
          setTimeout(() => selectYtCaptionTrack(pref), 450);
          setTimeout(() => { if (!selectYtCaptionTrack(pref)) fetchPerfTimedtext(vid, pref); }, 1100);
        } else {
          setTimeout(() => fetchPerfTimedtext(vid, pref), 900);
        }
      }
      if (ev.data.__nds === 'seek') {
        const sec = Math.max(0, (ev.data.ms || 0) / 1000);
        const mp = document.getElementById('movie_player');
        if (mp && typeof mp.seekTo === 'function') {
          try { mp.seekTo(sec, true); return; } catch (e) { /* fall back */ }
        }
        const v = findActiveVideo(['video.html5-main-video', '#movie_player video', 'video']);
        if (v) v.currentTime = sec;
      }
    });
    return;
  }

  // ==================== AMAZON PRIME VIDEO ====================
  if (isPrime) {
    listenPageFetch();

    const PLAYBACK_RE = /Get(?:Vod)?PlaybackResources/i;
    const SUB_URL_RE = /\.(?:ttml2?|dfxp|vtt)(?:\?|$)|\/subtitles?\//i;
    let lastPrimeTracksMsg = null;
    const recentPrimeBodies = [];

    function extractPrimeTracks(data) {
      if (!data || typeof data !== 'object') return;
      const lists = [data.subtitleUrls, data.timedTextUrls, data.forcedNarratives].filter(Array.isArray);
      const flat = lists.flat();
      const tracks = [];
      for (const s of flat) {
        if (!s || !s.url) continue;
        const format = String(s.format || (String(s.url).match(/\.(ttml2?|dfxp|vtt)(?:\?|$)/i) || ['', 'ttml2'])[1]).toLowerCase();
        const typeRaw = String(s.type || '').toLowerCase();
        const forced = typeRaw.includes('forced') || !!s.isForced;
        const type = forced ? 'forced' : (typeRaw.includes('closed') || typeRaw.includes('sdh') || /\[cc\]/i.test(s.displayName || '') ? 'closedcaptions' : 'subtitles');
        tracks.push({
          lang: s.languageCode || s.locale || '',
          label: s.displayName || s.languageCode || '',
          type,
          forced,
          urls: { [format]: s.url },
        });
      }
      const catalog = (data.catalogMetadata && data.catalogMetadata.catalog) || {};
      const asin = catalog.id || (data.returnedTitleRendition && data.returnedTitleRendition.asin) || '';
      const title = catalog.title || '';
      if (tracks.length || asin) {
        console.log('[NDS] prime playback resources', asin || '(unknown)', tracks.map(t => `${t.lang}/${t.type}`).join(' ') || '(no tracks)');
        lastPrimeTracksMsg = {
          __nds: 'tracks',
          site: 'prime',
          movieId: asin ? 'pv:' + asin : '',
          title,
          tracks,
        };
        window.postMessage(lastPrimeTracksMsg, '*');
      }
    }

    function maybeEmitSubBody(url, text) {
      if (!text || text.length < 20) return;
      const head = text.slice(0, 300);
      if (!/WEBVTT|<(?:\w+:)?tt\b|<(?:\w+:)?p\b/i.test(head)) return;
      const msg = { __nds: 'prime_sub_body', url, text };
      recentPrimeBodies.push(msg);
      if (recentPrimeBodies.length > 6) recentPrimeBodies.shift();
      window.postMessage(msg, '*');
    }

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (...args) {
        const url = urlOfFetchArg(args[0]);
        const p = origFetch.apply(this, args);
        if (url && PLAYBACK_RE.test(url)) {
          p.then(r => { if (r && r.ok) r.clone().json().then(extractPrimeTracks).catch(() => {}); }).catch(() => {});
        } else if (url && SUB_URL_RE.test(url)) {
          p.then(r => { if (r && r.ok) r.clone().text().then(t => maybeEmitSubBody(url, t)).catch(() => {}); }).catch(() => {});
        }
        return p;
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__ndsUrl = typeof url === 'string' ? url : String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const url = this.__ndsUrl || '';
      if (PLAYBACK_RE.test(url)) {
        this.addEventListener('load', () => {
          if (this.status >= 200 && this.status < 300) {
            readXhrText(this, text => { try { extractPrimeTracks(JSON.parse(text)); } catch (e) { /* ignore */ } });
          }
        });
      } else if (SUB_URL_RE.test(url)) {
        this.addEventListener('load', () => {
          if (this.status >= 200 && this.status < 300) {
            readXhrText(this, text => maybeEmitSubBody(url, text));
          }
        });
      }
      return origSend.apply(this, args);
    };

    function emitPrimePerf() {
      try {
        const urls = performance.getEntriesByType('resource')
          .map(e => e.name)
          .filter(u => SUB_URL_RE.test(u));
        if (urls.length) window.postMessage({ __nds: 'prime_resource_urls', urls }, '*');
      } catch (e) { /* ignore */ }
    }
    window.__ndsRescan = () => {
      if (lastPrimeTracksMsg) window.postMessage(lastPrimeTracksMsg, '*');
      for (const msg of recentPrimeBodies) window.postMessage(msg, '*');
      emitPrimePerf();
    };

    window.addEventListener('message', ev => {
      if (ev.source !== window || !ev.data) return;
      if (ev.data.__nds === 'rescan') { window.__ndsRescan(); return; }
      if (ev.data.__nds === 'prime_scan_perf') {
        emitPrimePerf();
      }
      if (ev.data.__nds === 'seek') {
        const v = findActiveVideo([
          '#dv-web-player.dv-player-fullscreen video',
          '.atvwebplayersdk-video-surface video',
          '.webPlayerSDKContainer video',
          '.rendererContainer video',
          'video',
        ]);
        if (v) v.currentTime = Math.max(0, (ev.data.ms || 0) / 1000);
      }
    });
  }
})();
