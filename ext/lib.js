// Pure helpers: subtitle parsing, platform detection, literal translation batching/caching,
// lemmatizing, dictionary/idiom lookup. Shared by content.js, background.js (browser) and test.js (node).
(function (root) {
  'use strict';

  // ---------- platform detection ----------
  function detectSite(urlStr) {
    let u;
    try { u = new URL(String(urlStr || '')); } catch (e) { return 'unknown'; }
    const h = u.hostname.toLowerCase();
    if (h === 'netflix.com' || h.endsWith('.netflix.com')) return 'netflix';
    if (h === 'youtube.com' || h.endsWith('.youtube.com') || h === 'youtu.be') return 'youtube';
    if (h === 'primevideo.com' || h.endsWith('.primevideo.com') ||
        h === 'amazon.co.jp' || h.endsWith('.amazon.co.jp') ||
        h === 'amazon.com' || h.endsWith('.amazon.com')) return 'prime';
    // local stand-in demo page used by tools/screenshots.mjs
    if ((h === '127.0.0.1' || h === 'localhost') && /\/watch\/\d+/.test(u.pathname)) return 'netflix';
    return 'unknown';
  }

  function extractYoutubeId(urlStr) {
    let u;
    try { u = new URL(String(urlStr || '')); } catch (e) { return null; }
    if (u.pathname === '/watch') return u.searchParams.get('v') || null;
    const m = u.pathname.match(/^\/(?:shorts|live|embed)\/([A-Za-z0-9_-]{6,})/);
    if (m) return m[1];
    if (u.hostname.toLowerCase() === 'youtu.be') {
      const p = u.pathname.replace(/^\/+/, '').split('/')[0];
      return p || null;
    }
    return null;
  }

  function extractPrimeId(urlStr) {
    let u;
    try { u = new URL(String(urlStr || '')); } catch (e) { return null; }
    const patterns = [
      /\/gp\/video\/detail\/([A-Za-z0-9._-]{8,})/i,
      /\/detail\/([A-Za-z0-9._-]{8,})/i,
      /\/dp\/([A-Z0-9]{8,})/i,
      /\/gp\/product\/([A-Z0-9]{8,})/i,
    ];
    for (const re of patterns) {
      const m = u.pathname.match(re);
      if (m) return m[1];
    }
    return u.searchParams.get('gti') || u.searchParams.get('asin') || u.searchParams.get('titleId') || null;
  }

  // Classify a YouTube /api/timedtext URL cleanly (never confuse lang=en&tlang=ja with English!)
  function classifyYouTubeTimedtextUrl(urlStr) {
    let u;
    try { u = new URL(String(urlStr || ''), 'https://www.youtube.com'); } catch (e) {
      return { videoId: '', lang: '', kind: '', tlang: '', effectiveLang: '', isEnglish: false, canStripTlangForEn: false };
    }
    const videoId = u.searchParams.get('v') || '';
    const lang = (u.searchParams.get('lang') || '').trim();
    const kind = (u.searchParams.get('kind') || '').trim();
    const tlang = (u.searchParams.get('tlang') || '').trim();
    const effectiveLang = tlang || lang;
    const isEnglish = /^en(?:$|[-_])/i.test(effectiveLang);
    const canStripTlangForEn = !isEnglish && /^en(?:$|[-_])/i.test(lang) && !!tlang;
    return { videoId, lang, kind, tlang, effectiveLang, isEnglish, canStripTlangForEn };
  }

  // Strip tlang= from a signed YouTube timedtext URL (tlang is not in sparams) to obtain real English cues.
  function stripYouTubeTlang(urlStr) {
    try {
      const u = new URL(String(urlStr || ''), 'https://www.youtube.com');
      u.searchParams.delete('tlang');
      if (!u.searchParams.get('fmt')) u.searchParams.set('fmt', 'json3');
      return u.toString();
    } catch (e) { return ''; }
  }

  // Content safeguard: reject Japanese auto-translated text (hiragana/katakana) from being treated as English cues.
  function isLikelyEnglishCues(cues) {
    if (!Array.isArray(cues) || !cues.length) return false;
    const sample = cues.slice(0, 20).map(c => (c && (c.text || c.en)) || '').join(' ');
    const kana = (sample.match(/[ぁ-んァ-ヶ]/g) || []).length;
    const latin = (sample.match(/[A-Za-z]/g) || []).length;
    if (kana >= 4 && kana * 2 >= latin) return false;
    if (kana >= 12) return false;
    return latin >= 6;
  }

  // ---------- subtitle parsing ----------
  function decodeEntities(s) {
    return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
      .replace(/&amp;/g, '&');
  }
  function cleanText(s) {
    const noRuby = String(s || '').replace(/<(?:[\w-]+:)?span\b[^>]*\btts:ruby\s*=\s*["']text["'][^>]*>[\s\S]*?<\/(?:[\w-]+:)?span>/gi, '');
    const noAss = noRuby.replace(/\{\\[^}]*\}/g, '');
    return decodeEntities(noAss.replace(/<(?:[\w-]+:)?br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
      .split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  }

  // Closed captions also carry sound descriptions ("[sighs]", "(laughs)"), speaker
  // labels ("[Maya] What?", "SAM: Hi") and song lyrics ("♪ La la ♪").
  // Keeps only the spoken words; '' when nothing is left.
  function stripSdh(text) {
    const lines = text.split('\n').map(line => {
      const dash = /^\s*-/.test(line) ? '-' : '';
      let l = line.replace(/^\s*-\s*/, '');
      if (/[♪♫]/.test(l)) return '';
      l = l.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
        .replace(/^\s*[A-Z][A-Z0-9 .'-]{1,24}:\s*/, '')
        .replace(/\s{2,}/g, ' ').trim();
      return /[A-Za-z0-9]/.test(l) ? dash + l : '';
    }).filter(Boolean);
    if (lines.length === 1) lines[0] = lines[0].replace(/^-\s*/, ''); // the other speaker was only a sound
    return lines.join('\n');
  }

  function parseClock(t, tickRate = 10000000, frameRate = 24) {
    t = String(t).trim();
    let m;
    if ((m = t.match(/^([\d.]+)t$/))) return (+m[1] / tickRate) * 1000;
    if ((m = t.match(/^([\d.]+)(ms|s|m|h)$/))) {
      const mult = { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2]];
      return +m[1] * mult;
    }
    const parts = t.replace(',', '.').split(':');
    // SMPTE timecode HH:MM:SS:FF (used by Amazon Prime Video TTML2/DFXP)
    if (parts.length === 4) {
      const [h, min, sec, f] = parts.map(Number);
      const fps = frameRate || 24;
      return ((h * 60 + min) * 60 + sec + (f / fps)) * 1000;
    }
    const p = parts.map(Number);
    if (p.length === 3) return ((p[0] * 60 + p[1]) * 60 + p[2]) * 1000;
    if (p.length === 2) return (p[0] * 60 + p[1]) * 1000;
    return +t * 1000;
  }

  function mergeSameTimeCues(cues) {
    const sorted = cues.slice().sort((x, y) => x.start - y.start || x.end - y.end);
    const out = [];
    for (const c of sorted) {
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.start - c.start) < 20 && Math.abs(prev.end - c.end) < 20) {
        if (!prev.text.split('\n').includes(c.text)) prev.text += '\n' + c.text;
      } else {
        out.push({ start: c.start, end: c.end, text: c.text });
      }
    }
    return out;
  }

  function parseVTT(text) {
    const cues = [];
    const blocks = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n\n+/);
    for (const b of blocks) {
      const trimmed = b.trim();
      if (!trimmed || /^(?:WEBVTT|NOTE|STYLE|REGION)\b/.test(trimmed)) continue;
      const lines = b.split('\n');
      const i = lines.findIndex(l => l.includes('-->'));
      if (i < 0) continue;
      const [a, z] = lines[i].split('-->');
      const raw = lines.slice(i + 1).join('\n').replace(/<\d{2}:\d{2}(?::\d{2})?\.\d{3}>/g, '');
      const txt = cleanText(raw);
      if (!txt) continue;
      const start = parseClock(a, 1);
      const end = parseClock(z.trim().split(/\s+/)[0], 1);
      if (Number.isNaN(start) || Number.isNaN(end)) continue;
      cues.push({ start, end, text: txt });
    }
    return cues;
  }

  function parseSRT(text) {
    const cues = [];
    const blocks = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n\n+/);
    for (const b of blocks) {
      const lines = b.split('\n');
      const i = lines.findIndex(l => l.includes('-->'));
      if (i < 0) continue;
      const [a, z] = lines[i].split('-->');
      const txt = cleanText(lines.slice(i + 1).join('\n'));
      if (!txt) continue;
      const start = parseClock(a, 1);
      const end = parseClock(z.trim().split(/\s+/)[0], 1);
      if (Number.isNaN(start) || Number.isNaN(end)) continue;
      cues.push({ start, end: Math.max(start + 100, end), text: txt });
    }
    return cues.sort((x, y) => x.start - y.start);
  }

  function parseTTML(xml) {
    const src = String(xml || '');
    const tr = src.match(/ttp:tickRate\s*=\s*["'](\d+)["']/);
    const tickRate = tr ? +tr[1] : 10000000;
    const fr = src.match(/ttp:frameRate\s*=\s*["']([\d.]+)["']/);
    const fm = src.match(/ttp:frameRateMultiplier\s*=\s*["'](\d+)\s+(\d+)["']/);
    let frameRate = fr ? +fr[1] : 24;
    if (fm && +fm[2]) frameRate = frameRate * (+fm[1] / +fm[2]);
    const cues = [];
    const re = /<(?:[\w-]+:)?p\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?p>/gi;
    let m;
    while ((m = re.exec(src))) {
      const b = m[1].match(/\bbegin\s*=\s*["']([^"']+)["']/);
      const e = m[1].match(/\bend\s*=\s*["']([^"']+)["']/);
      const d = m[1].match(/\bdur\s*=\s*["']([^"']+)["']/);
      if (!b || (!e && !d)) continue;
      const txt = cleanText(m[2]);
      if (!txt) continue;
      const start = parseClock(b[1], tickRate, frameRate);
      const end = e ? parseClock(e[1], tickRate, frameRate) : start + parseClock(d[1], tickRate, frameRate);
      if (Number.isNaN(start) || Number.isNaN(end)) continue;
      cues.push({ start, end: Math.max(start + 100, end), text: txt });
    }
    return mergeSameTimeCues(cues);
  }

  // Split overly long cues (e.g. multi-sentence YouTube ASR blocks) at natural sentence/clause
  // boundaries so subtitles stay concise (1-2 lines) instead of tall 3-4 line paragraphs.
  function splitLongCues(cues, maxChars = 95) {
    const out = [];
    for (const c of cues || []) {
      const text = String(c.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (text.length <= maxChars) { out.push({ start: c.start, end: c.end, text }); continue; }
      const parts = [];
      let rem = text;
      while (rem.length > maxChars) {
        let cut = -1;
        // Prefer sentence end (. ? !) in the middle 30%..95% of maxChars
        const windowStr = rem.slice(0, maxChars + 1);
        const minCut = Math.floor(maxChars * 0.35);
        for (let i = windowStr.length - 1; i >= minCut; i--) {
          if (/[.!?]/.test(windowStr[i]) && (i + 1 === windowStr.length || /\s/.test(windowStr[i + 1]))) {
            cut = i + 1; break;
          }
        }
        // Next prefer clause punctuation (, ; : —)
        if (cut < 0) {
          for (let i = windowStr.length - 1; i >= minCut; i--) {
            if (/[,;:]/.test(windowStr[i]) && (i + 1 === windowStr.length || /\s/.test(windowStr[i + 1]))) {
              cut = i + 1; break;
            }
          }
        }
        // Fallback: split on whitespace near maxChars
        if (cut < 0) {
          const sp = windowStr.lastIndexOf(' ');
          cut = sp >= minCut ? sp : maxChars;
        }
        const chunk = rem.slice(0, cut).trim();
        if (chunk) parts.push(chunk);
        rem = rem.slice(cut).trim();
      }
      if (rem) parts.push(rem);
      if (parts.length <= 1) { out.push({ start: c.start, end: c.end, text }); continue; }
      const totalChars = parts.reduce((acc, p) => acc + p.length, 0) || 1;
      const dur = Math.max(200, c.end - c.start);
      let cursor = c.start;
      parts.forEach((p, idx) => {
        const segDur = idx === parts.length - 1 ? Math.max(100, c.end - cursor) : Math.max(150, Math.round(dur * (p.length / totalChars)));
        const segEnd = idx === parts.length - 1 ? Math.max(cursor + 100, c.end) : Math.min(c.end, cursor + segDur);
        out.push({ start: cursor, end: segEnd, text: p });
        cursor = segEnd;
      });
    }
    return out;
  }

  function parseYouTubeJson3(input) {
    let data = input;
    if (typeof input === 'string') {
      try { data = JSON.parse(input); } catch (e) { return []; }
    }
    if (!data || !Array.isArray(data.events)) return [];
    const raw = [];
    for (const ev of data.events) {
      if (!Array.isArray(ev.segs) || typeof ev.tStartMs !== 'number') continue;
      const joined = ev.segs.map(s => (s && typeof s.utf8 === 'string' ? s.utf8 : '')).join('');
      const txt = cleanText(joined);
      if (!txt) continue;
      const start = Math.max(0, ev.tStartMs);
      const dur = typeof ev.dDurationMs === 'number' && ev.dDurationMs > 0 ? ev.dDurationMs : 2500;
      raw.push({ start, end: start + dur, text: txt });
    }
    const merged = mergeSameTimeCues(raw);
    // YouTube auto-generated captions (ASR) overlap heavily so multiple lines roll on screen;
    // clamp each cue's end to the next cue's start so cues stay sequential and readable.
    for (let i = 0; i < merged.length - 1; i++) {
      if (merged[i].end > merged[i + 1].start && merged[i + 1].start > merged[i].start) {
        merged[i].end = merged[i + 1].start;
      }
    }
    return splitLongCues(merged, 95);
  }

  function parseYouTubeXml(xml) {
    const src = String(xml || '');
    const cues = [];
    // Modern srv3 XML: <timedtext format="3"><body><p t="1000" d="3200"><s>...</s></p></body></timedtext>
    if (/<timedtext\b/i.test(src) || /<p\b[^>]*\bt\s*=\s*["']\d+["']/i.test(src)) {
      const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
      let m;
      while ((m = re.exec(src))) {
        const tm = m[1].match(/\bt\s*=\s*["'](\d+)["']/);
        if (!tm) continue;
        const dm = m[1].match(/\bd\s*=\s*["'](\d+)["']/);
        const txt = cleanText(decodeEntities(m[2]));
        if (!txt) continue;
        const start = +tm[1];
        const dur = dm ? +dm[1] : 2500;
        cues.push({ start, end: start + Math.max(100, dur), text: txt });
      }
    } else {
      // Legacy XML: <transcript><text start="1.2" dur="3.4">...</text></transcript>
      const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
      let m;
      while ((m = re.exec(src))) {
        const sm = m[1].match(/\bstart\s*=\s*["']([\d.]+)["']/);
        if (!sm) continue;
        const dm = m[1].match(/\bdur\s*=\s*["']([\d.]+)["']/);
        // YouTube legacy XML frequently double-encodes entities (&amp;#39;)
        const txt = cleanText(decodeEntities(m[2]));
        if (!txt) continue;
        const start = Math.round(+sm[1] * 1000);
        const dur = dm ? Math.round(+dm[1] * 1000) : 2500;
        cues.push({ start, end: start + Math.max(100, dur), text: txt });
      }
    }
    const merged = mergeSameTimeCues(cues);
    for (let i = 0; i < merged.length - 1; i++) {
      if (merged[i].end > merged[i + 1].start && merged[i + 1].start > merged[i].start) {
        merged[i].end = merged[i + 1].start;
      }
    }
    return splitLongCues(merged, 95);
  }

  function parseSubtitles(text) {
    const src = String(text || '');
    const head = src.slice(0, 400).trimStart();
    if (head.startsWith('{') && /"events"\s*:/.test(src.slice(0, 2000))) return parseYouTubeJson3(src);
    if (/^\uFEFF?WEBVTT/.test(head)) return parseVTT(src);
    if (/<(?:transcript|timedtext)\b/i.test(head) || /<text\b[^>]*\bstart\s*=/.test(head)) return parseYouTubeXml(src);
    if (/<(?:[\w-]+:)?tt\b/i.test(head) || /<(?:[\w-]+:)?p\b[^>]*\bbegin\s*=/.test(head)) return parseTTML(src);
    if (/^\uFEFF?\d+\s*\r?\n\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(head)) return parseSRT(src);
    if (head.includes('<') && /<(?:[\w-]+:)?p\b/i.test(src)) return parseTTML(src);
    if (src.includes('-->')) return parseSRT(src);
    return parseVTT(src);
  }

  function applyOffset(cues, offsetMs) {
    const delta = Number(offsetMs) || 0;
    return cues.map(c => {
      const baseStart = typeof c.rawStart === 'number' ? c.rawStart : c.start;
      const baseEnd = typeof c.rawEnd === 'number' ? c.rawEnd : c.end;
      const start = Math.max(0, Math.round(baseStart + delta));
      const end = Math.max(start + 100, Math.round(baseEnd + delta));
      return { ...c, rawStart: baseStart, rawEnd: baseEnd, start, end };
    });
  }

  // Decode uploaded .srt/.vtt bytes: UTF-16 BOM, UTF-8 (strict), else Windows-1252.
  function decodeSubtitleBuffer(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8.length >= 2 && u8[0] === 0xFF && u8[1] === 0xFE) return new TextDecoder('utf-16le').decode(u8.subarray(2));
    if (u8.length >= 2 && u8[0] === 0xFE && u8[1] === 0xFF) return new TextDecoder('utf-16be').decode(u8.subarray(2));
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8).replace(/^\uFEFF/, '');
    } catch (e) {
      return new TextDecoder('windows-1252').decode(u8);
    }
  }

  // ---------- GZIP & ZIP subtitle extraction (pure JS + Web DecompressionStream) ----------
  function isGzipBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return u8.length >= 2 && u8[0] === 0x1F && u8[1] === 0x8B;
  }

  function isZipBytes(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    return u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4B && (u8[2] === 0x03 || u8[2] === 0x05);
  }

  async function decompressBytes(u8, format) {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    writer.write(u8);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  // Parse ZIP Central Directory (handles data-descriptor entries reliably) and pick the best subtitle file.
  async function extractSubtitleFromZip(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    // Locate End of Central Directory (EOCD: 0x06054b50) within last 65KB
    let eocd = -1;
    const minOff = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Invalid ZIP archive (missing EOCD)');
    const totalEntries = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const entries = [];
    let pos = cdOffset;
    const td = new TextDecoder('utf-8');
    for (let idx = 0; idx < totalEntries && pos + 46 <= u8.length; idx++) {
      if (dv.getUint32(pos, true) !== 0x02014b50) break;
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const localOff = dv.getUint32(pos + 42, true);
      const name = td.decode(u8.subarray(pos + 46, pos + 46 + nameLen));
      entries.push({ name, method, compSize, localOff });
      pos += 46 + nameLen + extraLen + commentLen;
    }
    const subEntries = entries.filter(e =>
      !e.name.endsWith('/') &&
      !/(?:^|\/)(?:__MACOSX|\._)/i.test(e.name) &&
      /\.(?:srt|vtt|ttml2?|dfxp|xml)$/i.test(e.name)
    );
    if (!subEntries.length) throw new Error('No .srt / .vtt file found inside ZIP');
    // Prefer English .srt/.vtt files if multiple exist in archive
    subEntries.sort((a, b) => {
      const score = e => (/\.(?:srt|vtt)$/i.test(e.name) ? 10 : 0) + (/(?:^|[._\-\s])(en|eng|english)(?:[._\-\s]|$)/i.test(e.name) ? 5 : 0);
      return score(b) - score(a);
    });
    const pick = subEntries[0];
    if (pick.localOff + 30 > u8.length || dv.getUint32(pick.localOff, true) !== 0x04034b50) {
      throw new Error('Corrupt ZIP local file header');
    }
    const lNameLen = dv.getUint16(pick.localOff + 26, true);
    const lExtraLen = dv.getUint16(pick.localOff + 28, true);
    const dataStart = pick.localOff + 30 + lNameLen + lExtraLen;
    const compData = u8.subarray(dataStart, dataStart + pick.compSize);
    let raw;
    if (pick.method === 0) raw = compData;
    else if (pick.method === 8) raw = await decompressBytes(compData, 'deflate-raw');
    else throw new Error('Unsupported ZIP compression method: ' + pick.method);
    const baseName = pick.name.split('/').pop() || pick.name;
    return { name: baseName, text: decodeSubtitleBuffer(raw) };
  }

  async function extractSubtitleFromBytes(bytes, filename = 'subtitle.srt') {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (isZipBytes(u8)) return extractSubtitleFromZip(u8);
    if (isGzipBytes(u8)) {
      const raw = await decompressBytes(u8, 'gzip');
      const name = String(filename || 'subtitle.srt').replace(/\.gz$/i, '') || 'subtitle.srt';
      return { name, text: decodeSubtitleBuffer(raw) };
    }
    return { name: String(filename || 'subtitle.srt'), text: decodeSubtitleBuffer(u8) };
  }

  // Strip common third-party subtitle website promo cues (e.g. osdb.link / opensubtitles ads)
  const SUB_AD_RE = /(?:osdb\.link|opensubtitles\.org|subscene\.com|advertise your product|support us and become vip|watch online movies and series for free|sync and corrections by|synced and corrected by)/i;
  function stripSubtitleAds(cues) {
    if (!Array.isArray(cues)) return [];
    return cues.filter((c, i) => {
      if ((i < 3 || i >= cues.length - 3) && SUB_AD_RE.test(c.text || '')) return false;
      return true;
    });
  }

  // ---------- title cleanup, IMDb resolution & subtitle candidate ranking ----------
  function parseTitleQuery(rawTitle) {
    let s = String(rawTitle || '').trim();
    // Direct IMDb ID input (e.g. "tt2361509" or "tt0903747 S01E01")
    const directImdb = s.match(/\b(tt\d{6,10})\b/i);

    let season = null, episode = null;
    const epPatterns = [
      /\bS(\d{1,2})[\s._-]*E(\d{1,3})\b/i,
      /\bSeason\s*(\d{1,2})\s*[,:\-–]?\s*(?:Ep\.?|Episode)\s*(\d{1,3})\b/i,
      /シーズン\s*(\d{1,2})\s*[・、,\s\-–]*\s*(?:エピソード|Ep\.?|第)\s*(\d{1,3})\s*話?/i,
      /第\s*(\d{1,2})\s*シーズン\s*[・、,\s\-–]*\s*第\s*(\d{1,3})\s*話/i,
    ];
    for (const re of epPatterns) {
      const m = s.match(re);
      if (m) {
        season = parseInt(m[1], 10);
        episode = parseInt(m[2], 10);
        // Strip the matched episode chunk and any trailing episode title after it
        s = s.slice(0, m.index).trim() || s.replace(re, ' ').trim();
        break;
      }
    }

    // Remove Prime Video / streaming region badges and edition tags
    s = s
      .replace(/[（(][^）)]*(?:字幕|吹替|吹き替え|日本語|英語|4K|UHD|HD|Ultra HD|HDR|見放題|レンタル|購入|Amazon|Prime)[^）)]*[）)]/gi, ' ')
      .replace(/[\[【][^\]】]*(?:字幕|吹替|吹き替え|4K|UHD|HD|HDR|CC|SDH)[^\]】]*[\]】]/gi, ' ')
      .replace(/\s*[-–—|:]\s*(?:Amazon\.co\.jp|Prime Video|Amazon|Netflix|Watch online).*$/i, '')
      .replace(/\s*[-–—|:]\s*$/, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

    let year = null;
    const ym = s.match(/(?:\s+[（(]?|\s+)((?:19[2-9]\d|20[0-3]\d))[）)]?$/);
    if (ym && s.slice(0, ym.index).trim().length >= 2) {
      year = parseInt(ym[1], 10);
      s = s.slice(0, ym.index).trim();
    }

    const cleanTitle = s.trim();
    const isSeries = season != null && episode != null;
    const displayQuery = isSeries
      ? `${cleanTitle} S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`.trim()
      : cleanTitle;
    return {
      imdbId: directImdb ? directImdb[1].toLowerCase() : null,
      cleanTitle,
      displayQuery,
      season,
      episode,
      year,
      isSeries,
    };
  }

  function pickImdbSuggestion(data, info = {}) {
    const list = (data && Array.isArray(data.d) ? data.d : []).filter(x => x && /^tt\d+$/i.test(x.id || ''));
    if (!list.length) return null;
    const wantSeries = !!info.isSeries;
    const targetYear = info.year || null;
    const qNorm = String(info.cleanTitle || '').toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, '');

    const scored = list.map((item, idx) => {
      const qid = String(item.qid || item.q || '').toLowerCase();
      const isTv = /tvseries|tvminiseries|tv series|tv mini/i.test(qid);
      const isMovie = /movie|feature|tvmovie/i.test(qid);
      let score = 100 - idx * 6;
      if (wantSeries) {
        if (isTv) score += 60;
        else if (isMovie) score -= 25;
      } else {
        if (isMovie) score += 50;
        else if (isTv) score += 10;
        else score -= 30; // short / videoGame / episode
      }
      if (/short|videogame|musicvideo/i.test(qid)) score -= 50;
      if (targetYear && item.y) {
        const diff = Math.abs(item.y - targetYear);
        if (diff === 0) score += 45;
        else if (diff === 1) score += 20;
        else score -= 15;
      }
      if (qNorm && item.l) {
        const lNorm = String(item.l).toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf]+/g, '');
        if (lNorm === qNorm) score += 30;
      }
      if (typeof item.rank === 'number' && item.rank > 0) {
        score += Math.max(0, 25 - Math.log10(item.rank) * 5);
      }
      return { item, score, isTv };
    });
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0].item;
    return {
      imdbId: best.id.toLowerCase(),
      title: best.l || info.cleanTitle || '',
      year: best.y || null,
      type: scored[0].isTv || wantSeries ? 'series' : 'movie',
    };
  }

  function formatFps(rawFps, fpsMilli) {
    const val = fpsMilli ? Number(fpsMilli) / 1000 : Number(rawFps);
    if (!val || !Number.isFinite(val) || val < 15 || val > 120) return '';
    return val.toFixed(2).replace(/\.00$/, '');
  }

  function detectFormatTag(str) {
    const s = String(str || '');
    if (/\b(?:AMZN|AMAZON)\b/i.test(s)) return 'AMZN';
    if (/\b(?:WEB-?DL|WEBDL)\b/i.test(s)) return 'WEB-DL';
    if (/\bWEBRip\b/i.test(s)) return 'WEBRip';
    if (/\b(?:Blu-?Ray|BDRip|BRRip)\b/i.test(s)) return 'BluRay';
    if (/\bHDRip\b/i.test(s)) return 'HDRip';
    if (/\bHDTV\b/i.test(s)) return 'HDTV';
    if (/\bDVDRip|DVD\b/i.test(s)) return 'DVD';
    return '';
  }

  function buildCandidateLabel(c) {
    const parts = [];
    if (c.format) parts.push(c.format);
    if (c.fps) parts.push(c.fps + 'fps');
    if (c.hi) parts.push('HI');
    const release = (c.releaseGroup || c.fileName || '').replace(/\.(?:srt|vtt|gz|zip)$/i, '');
    if (release) parts.push(release.slice(0, 32));
    return parts.join(' · ') || 'English subtitle';
  }

  function normalizeStremioSubtitles(data) {
    const subs = (data && Array.isArray(data.subtitles)) ? data.subtitles : [];
    return subs
      .filter(s => s && s.url && /^(?:en|eng)\b/i.test(String(s.lang || '')))
      .map(s => {
        const fileName = s.subtitleFileName || s.movieReleaseName || `stremio-${s.id || ''}.srt`;
        const hi = /(?:^|[._\-\s\[])(?:HI|SDH|CC)(?:[._\-\s\]]|$)/i.test(fileName);
        const fps = formatFps(null, s.fpsMilli);
        const format = detectFormatTag(fileName) || detectFormatTag(s.movieReleaseName) || s.releaseFormat || '';
        const item = {
          id: 'stremio:' + (s.id || fnv1a(s.url)),
          provider: 'stremio',
          url: s.url,
          fileName,
          releaseGroup: s.releaseGroup || '',
          format,
          fps,
          hi,
          downloads: 0,
        };
        item.label = buildCandidateLabel(item);
        return item;
      });
  }

  function normalizeOpenSubtitlesRest(data) {
    const arr = Array.isArray(data) ? data : [];
    return arr
      .filter(s => s && (s.SubDownloadLink || s.ZipDownloadLink) && /^(?:en|eng)\b/i.test(String(s.ISO639 || s.SubLanguageID || 'en')))
      .filter(s => !s.SubFormat || /^(?:srt|vtt|sub)$/i.test(String(s.SubFormat)))
      .map(s => {
        const fileName = s.SubFileName || s.MovieReleaseName || `os-${s.IDSubtitleFile || ''}.srt`;
        const hi = String(s.SubHearingImpaired || '0') === '1' || /(?:^|[._\-\s\[])(?:HI|SDH|CC)(?:[._\-\s\]]|$)/i.test(fileName);
        const fps = formatFps(s.MovieFPS, null);
        const format = detectFormatTag(fileName) || detectFormatTag(s.MovieReleaseName) || s.InfoFormat || '';
        const item = {
          id: 'os:' + (s.IDSubtitleFile || s.IDSubtitle || fnv1a(s.SubDownloadLink || '')),
          provider: 'opensubtitles',
          url: s.SubDownloadLink || s.ZipDownloadLink,
          fileName,
          releaseGroup: s.InfoReleaseGroup || '',
          format,
          fps,
          hi,
          downloads: parseInt(s.SubDownloadsCnt || '0', 10) || 0,
        };
        item.label = buildCandidateLabel(item);
        return item;
      });
  }

  function rankSubtitleCandidates(candidates, limit = 8) {
    const seen = new Set();
    const deduped = [];
    for (const c of candidates || []) {
      if (!c || !c.url) continue;
      const key = String(c.fileName || c.url).toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(c);
    }
    const fmtScore = { AMZN: 45, 'WEB-DL': 40, WEBRip: 35, BluRay: 32, HDRip: 20, HDTV: 18, DVD: 8 };
    const scoreOf = c => {
      let sc = 0;
      if (c.provider === 'stremio') sc += 25; // UTF-8 cleaned, no osdb promo cues
      sc += fmtScore[c.format] || 10;
      if (c.fps && Math.abs(parseFloat(c.fps) - 23.98) < 0.05) sc += 15;
      if (!c.hi) sc += 4; // slight preference for clean dialogue; HI still stays in switcher
      if (/cam|hdts|telesync|screener|workprint/i.test(c.fileName || '')) sc -= 60;
      if (c.downloads > 0) sc += Math.min(20, Math.log10(c.downloads + 1) * 5);
      return sc;
    };
    deduped.sort((a, b) => scoreOf(b) - scoreOf(a));
    return deduped.slice(0, limit);
  }

  // Pick, for each target cue, the source cues that overlap it most in time.
  function alignCues(target, source) {
    let j = 0;
    return target.map(c => {
      while (j < source.length && source[j].end <= c.start) j++;
      const hits = [];
      for (let k = Math.max(0, j - 1); k < source.length && source[k].start < c.end; k++) {
        const ov = Math.min(c.end, source[k].end) - Math.max(c.start, source[k].start);
        if (ov > Math.min(300, (c.end - c.start) / 3)) hits.push(source[k].text);
      }
      return hits.join('\n');
    });
  }

  // ---------- literal translation batching, prompts & caching ----------
  function fnv1a(str) {
    let h = 0x811c9dc5;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function translationCacheKey(videoId, lang, mode, text, prevText) {
    const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
    const sig = fnv1a(norm(prevText) + '\u0000' + norm(text));
    return `${videoId || 'global'}|${langCode(lang)}|${mode || 'literal'}|${sig}`;
  }

  // Selects the next batch of untranslated cues, prioritizing cues starting at startIdx.
  // When lookahead is set (e.g. for paid AI calls), only translates within [startIdx, startIdx + lookahead).
  function planTranslationBatch(cues, startIdx, opts = {}) {
    const {
      field = 'jaLit',
      maxItems = 20,
      maxChars = 1500,
      lookahead = Infinity,
    } = opts;
    if (!Array.isArray(cues) || !cues.length) return [];
    const from = Math.max(0, Math.min(cues.length - 1, startIdx || 0));
    const limit = Number.isFinite(lookahead) ? Math.min(cues.length, from + lookahead) : cues.length;
    let k = -1;
    for (let j = from; j < limit; j++) {
      if (!cues[j][field]) { k = j; break; }
    }
    if (k < 0 && !Number.isFinite(lookahead)) {
      for (let j = 0; j < from; j++) {
        if (!cues[j][field]) { k = j; break; }
      }
    }
    if (k < 0) return [];
    const indices = [];
    for (let j = k, chars = 0; j < limit && indices.length < maxItems; j++) {
      if (cues[j][field]) break;
      const len = (cues[j].en || '').length;
      if (indices.length && chars + len > maxChars) break;
      chars += len;
      indices.push(j);
    }
    return indices;
  }

  function literalSchema() {
    return {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              i: { type: 'integer' },
              t: { type: 'string' },
            },
            required: ['i', 't'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    };
  }

  function geminiLiteralSchema() {
    return {
      type: 'OBJECT',
      properties: {
        items: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              i: { type: 'INTEGER' },
              t: { type: 'STRING' },
            },
            required: ['i', 't'],
            propertyOrdering: ['i', 't'],
          },
        },
      },
      required: ['items'],
      propertyOrdering: ['items'],
    };
  }

  function literalSystem(l) {
    const code = langCode(l);
    if (code === 'ja') {
      return 'あなたは英語学習者向けの字幕翻訳者です。与えられた番号付きの英語字幕を、英語の語順・表現・ニュアンスがそのまま対応づけて分かる「直訳の日本語」に訳してください。' +
        'ルール: ' +
        '1) 映画字幕のような過度な意訳・省略はしない（英語の言い回し・言い淀み・句動詞・比喩の意味を省かず残す）。' +
        '2) 不自然な機械語は避け、英語の構造が見える簡潔で分かりやすい日本語にする。' +
        '3) 各番号 i に対して必ず1つの訳 t を返す。複数行の会話（- で始まる行）は改行と - を保つ。' +
        '4) [context] 行は文脈理解の参考用なので出力に含めない。';
    }
    const name = LANGS[code][1];
    return `You are a subtitle translator for English learners. Translate each numbered English subtitle line into concise, faithful literal ${name} so the learner can map the English phrasing, idioms, and structure directly. ` +
      'Rules: ' +
      '1) Do not paraphrase heavily or omit nuances, hedges, phrasal verbs, or metaphors like theatrical subtitles do. ' +
      `2) Keep the ${name} clear and readable while staying close to the English wording. ` +
      '3) Return exactly one translation t for each numbered item i, preserving speaker dashes and line breaks. ' +
      '4) [context] lines are for continuity only; do not include them in the output.';
  }

  function literalPrompt(l, lines, contextLines = []) {
    const parts = [];
    if (contextLines.length) {
      parts.push('[context]');
      for (const c of contextLines) if (c) parts.push(c.replace(/\n/g, ' / '));
      parts.push('');
    }
    parts.push('[translate]');
    lines.forEach((line, idx) => {
      parts.push(`${idx}: ${line.replace(/\n/g, ' \\n ')}`);
    });
    return parts.join('\n');
  }

  function parseJsonLoose(text) {
    let raw = String(text || '').trim();
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) raw = fenced[1].trim();
    try {
      return JSON.parse(raw);
    } catch (firstErr) {
      const objStart = raw.indexOf('{');
      const objEnd = raw.lastIndexOf('}');
      if (objStart >= 0 && objEnd > objStart) {
        try { return JSON.parse(raw.slice(objStart, objEnd + 1)); } catch (_) { /* fall through */ }
      }
      const arrStart = raw.indexOf('[');
      const arrEnd = raw.lastIndexOf(']');
      if (arrStart >= 0 && arrEnd > arrStart) {
        try { return JSON.parse(raw.slice(arrStart, arrEnd + 1)); } catch (_) { /* fall through */ }
      }
      throw firstErr;
    }
  }

  function parseLiteralResponse(text, expectedCount) {
    const parsed = parseJsonLoose(text);
    const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
    if (!items) throw new Error('invalid literal translation payload');
    const out = new Array(expectedCount).fill('');
    for (const item of items) {
      if (!item || typeof item.i !== 'number' || item.i < 0 || item.i >= expectedCount) continue;
      out[item.i] = String(item.t || '').replace(/\s*(?:\\n|\r?\n)\s*/g, '\n').trim();
    }
    return out;
  }

  function isReloadedError(err) {
    const msg = String((err && err.message) || err || '');
    return /extension reloaded|Extension context invalidated|Receiving end does not exist/i.test(msg);
  }

  function formatContextError(err, aiName = 'AI', isJa = true) {
    const msg = String((err && err.message) || err || '');
    const ai = aiName || 'AI';
    if (isReloadedError(err)) {
      return {
        text: isJa
          ? '（拡張機能が更新されました。このタブを再読み込み ⌘R してください）'
          : '(Extension was updated. Reload this tab with ⌘R / F5.)',
        showSettings: false,
      };
    }
    if (/credit balance/i.test(msg)) {
      return {
        text: isJa ? '（Claudeのクレジット残高がありません）' : '(No Claude credit left)',
        showSettings: true,
      };
    }
    if (/no (?:Claude|Gemini) API key/i.test(msg)) {
      return {
        text: isJa ? '（APIキーが未設定です）' : '(No API key configured)',
        showSettings: true,
      };
    }
    if (/nano unavailable/i.test(msg)) {
      return {
        text: isJa ? '（このブラウザの内蔵AIは利用できません）' : '(Built-in browser AI is unavailable here)',
        showSettings: true,
      };
    }
    if (/HTTP 429/.test(msg)) {
      return {
        text: isJa ? `（${ai}の回数制限です。少し待ってからもう一度）` : `(${ai} rate limit: try again in a moment)`,
        showSettings: false,
      };
    }
    if (/HTTP 40[13]/.test(msg)) {
      return {
        text: isJa ? `（${ai}のAPIキーが無効です。設定を確認してください）` : `(${ai} API key is invalid — check settings)`,
        showSettings: true,
      };
    }
    if (/HTTP 404/.test(msg)) {
      return {
        text: isJa ? `（${ai}のモデルが見つかりません。設定のAPIテストを実行してください）` : `(${ai} model not found — run API test in settings)`,
        showSettings: true,
      };
    }
    if (/HTTP 400/.test(msg)) {
      return {
        text: isJa ? `（${ai}のリクエストエラー。設定のAPIテストで確認してください）` : `(${ai} request error — check API test in settings)`,
        showSettings: true,
      };
    }
    if (/HTTP 5\d\d/.test(msg)) {
      return {
        text: isJa ? `（${ai}が混雑しています。少し待ってからもう一度）` : `(${ai} is busy: try again in a moment)`,
        showSettings: false,
      };
    }
    if (/Failed to fetch|NetworkError|network|timeout/i.test(msg)) {
      return {
        text: isJa ? '（ネットワーク接続を確認してください）' : '(Network error — check your connection)',
        showSettings: false,
      };
    }
    if (/JSON|Unexpected token|SyntaxError/i.test(msg)) {
      return {
        text: isJa ? `（${ai}の応答形式を解釈できませんでした。もう一度クリックしてください）` : `(${ai} returned an unexpected format — try clicking again)`,
        showSettings: false,
      };
    }
    return {
      text: isJa ? '（文脈での意味を取得できませんでした）' : '(Could not get the meaning in context)',
      showSettings: false,
    };
  }

  // ---------- tokenizing & lemmatizing ----------
  function tokenize(text) {
    // returns [{t: surface, w: lowercase word or null}]
    const out = [];
    const re = /([A-Za-z]+(?:['’][A-Za-z]+)*)|([^A-Za-z]+)/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[1]) out.push({ t: m[1], w: m[1].toLowerCase().replace(/’/g, "'") });
      else out.push({ t: m[2], w: null });
    }
    return out;
  }

  const IRREG = {
    was: 'be', were: 'be', is: 'be', are: 'be', am: 'be', been: 'be', being: 'be',
    has: 'have', had: 'have', does: 'do', did: 'do', done: 'do',
    went: 'go', gone: 'go', got: 'get', gotten: 'get', made: 'make', said: 'say',
    took: 'take', taken: 'take', came: 'come', saw: 'see', seen: 'see',
    knew: 'know', known: 'know', thought: 'think', found: 'find', gave: 'give',
    given: 'give', told: 'tell', felt: 'feel', left: 'leave', kept: 'keep',
    brought: 'bring', bought: 'buy', began: 'begin', begun: 'begin',
    ran: 'run', held: 'hold', stood: 'stand', heard: 'hear', meant: 'mean',
    met: 'meet', paid: 'pay', sat: 'sit', spoke: 'speak', spoken: 'speak',
    lost: 'lose', sent: 'send', built: 'build', fell: 'fall', fallen: 'fall',
    caught: 'catch', taught: 'teach', fought: 'fight', wrote: 'write',
    written: 'write', broke: 'break', broken: 'break', chose: 'choose',
    chosen: 'choose', drove: 'drive', driven: 'drive', ate: 'eat', eaten: 'eat',
    drank: 'drink', drunk: 'drink', forgot: 'forget', forgotten: 'forget',
    grew: 'grow', grown: 'grow', threw: 'throw', thrown: 'throw', wore: 'wear',
    worn: 'wear', won: 'win', hung: 'hang', shook: 'shake', blew: 'blow',
    blown: 'blow', woke: 'wake', hid: 'hide', hidden: 'hide', led: 'lead',
    slept: 'sleep', spent: 'spend', stuck: 'stick', swore: 'swear',
    understood: 'understand', freaked: 'freak', children: 'child', men: 'man',
    women: 'woman', people: 'person', feet: 'foot', teeth: 'tooth', mice: 'mouse',
    better: 'good', best: 'good', worse: 'bad', worst: 'bad',
    gonna: 'going to', wanna: 'want to', gotta: 'have got to', "ain't": 'be not',
  };
  const CONTR = { "n't": '', "'s": '', "'re": '', "'ve": '', "'ll": '', "'d": '', "'m": '' };

  // candidate base forms, most likely first
  function lemmas(w) {
    const c = [w];
    const add = x => { if (x && x.length > 1 && !c.includes(x)) c.push(x); };
    for (const k in CONTR) if (w.endsWith(k) && w.length > k.length + 1) add(w.slice(0, -k.length));
    if (w === "can't") add('can'); if (w === "won't") add('will');
    let base = c[c.length - 1];
    if (base.endsWith('in') && base.length > 4 && !base.endsWith('ain')) { base = base + 'g'; add(base); } // talkin' → talking
    if (IRREG[base]) add(IRREG[base]);
    const s = base;
    if (s.endsWith('ies')) add(s.slice(0, -3) + 'y');
    if (s.endsWith('es')) add(s.slice(0, -2));
    if (s.endsWith('s') && !s.endsWith('ss')) add(s.slice(0, -1));
    if (s.endsWith('ied')) add(s.slice(0, -3) + 'y');
    if (s.endsWith('ed')) { add(s.slice(0, -2)); add(s.slice(0, -1)); undouble(s.slice(0, -2), add); }
    if (s.endsWith('ing')) { add(s.slice(0, -3)); add(s.slice(0, -3) + 'e'); undouble(s.slice(0, -3), add); }
    if (s.endsWith('ier')) add(s.slice(0, -3) + 'y');
    if (s.endsWith('iest')) add(s.slice(0, -4) + 'y');
    if (s.endsWith('er')) { add(s.slice(0, -2)); add(s.slice(0, -1)); }
    if (s.endsWith('est')) { add(s.slice(0, -3)); add(s.slice(0, -2)); }
    if (s.endsWith('ly')) add(s.slice(0, -2));
    return c;
  }
  function undouble(s, add) {
    if (s.length > 2 && s[s.length - 1] === s[s.length - 2]) add(s.slice(0, -1));
  }

  // ---------- dictionary lookup ----------
  const OBJ = new Set(['it', 'them', 'him', 'her', 'me', 'you', 'us', 'this', 'that', 'something', 'someone', 'everything', 'things', 'stuff']);

  function lookupWord(dict, w) {
    for (const l of lemmas(w)) {
      let mean = dict.w[l] || (l.includes(' ') && dict.p[l]);
      if (!mean) continue;
      // "gave → giveの過去形": also show the base word's meaning
      const ref = mean.match(/^([a-z]+)の(?:過去|過去分詞|現在分詞|複数|三人称|比較|最上)/);
      if (ref && ref[1] !== l && dict.w[ref[1]]) return { head: ref[1], mean: `(${l}: ${mean.split(' / ')[0]}) / ` + dict.w[ref[1]] };
      return { head: l, mean };
    }
    return null;
  }

  // words: array of lowercase words (only word tokens) for one subtitle line.
  // i: index of hovered word. Returns longest idiom covering i, if any.
  function lookupPhrase(dict, words, i) {
    let best = null;
    const firstForms = idx => lemmas(words[idx]);
    for (let start = Math.max(0, i - 4); start <= i; start++) {
      for (let len = 6; len >= 2; len--) {
        const end = start + len; // exclusive
        if (end > words.length || end <= i) continue;
        const rest = words.slice(start + 1, end);
        const variants = [rest];
        // separable phrasal verbs: "figure it out" → "figure out"
        const noObj = rest.filter((w, k) => !(OBJ.has(w) && k < rest.length - 1));
        if (noObj.length !== rest.length && noObj.length >= 1) variants.push(noObj);
        for (const f of firstForms(start)) {
          for (const v of variants) {
            const key = [f, ...v].join(' ');
            if (dict.p[key] && (!best || len > best.len)) {
              best = { head: key, mean: dict.p[key], len, start, end, surface: words.slice(start, end).join(' ') };
            }
          }
        }
      }
    }
    return best;
  }

  // ---------- the learner's language ----------
  // Subtitles are translated into it and the AI explains in it. The UI is Japanese for
  // Japanese and English for everyone else. [native name, English name]
  const LANGS = {
    ja: ['日本語', 'Japanese'], ko: ['한국어', 'Korean'], 'zh-CN': ['简体中文', 'Simplified Chinese'],
    'zh-TW': ['繁體中文', 'Traditional Chinese'], es: ['Español', 'Spanish'], pt: ['Português', 'Portuguese'],
    fr: ['Français', 'French'], de: ['Deutsch', 'German'], it: ['Italiano', 'Italian'], ru: ['Русский', 'Russian'],
    uk: ['Українська', 'Ukrainian'], pl: ['Polski', 'Polish'], tr: ['Türkçe', 'Turkish'], ar: ['العربية', 'Arabic'],
    hi: ['हिन्दी', 'Hindi'], id: ['Bahasa Indonesia', 'Indonesian'], vi: ['Tiếng Việt', 'Vietnamese'], th: ['ไทย', 'Thai'],
  };
  const langCode = l => (LANGS[l] ? l : 'ja');
  const chromeLang = l => ({ 'zh-CN': 'zh', 'zh-TW': 'zh-Hant' }[l] || l); // Chrome's Translator / Prompt API
  const netflixLang = l => ({ 'zh-CN': 'zh-hans', 'zh-TW': 'zh-hant' }[l] || l); // start of Netflix's track codes
  // From the browser's language, for a first start (English speakers get Japanese, the original)
  function guessLang(nav) {
    const n = String(nav || '');
    if (/^zh/i.test(n)) return /TW|HK|MO|Hant/i.test(n) ? 'zh-TW' : 'zh-CN';
    const base = n.split('-')[0].toLowerCase();
    return LANGS[base] ? base : 'ja';
  }

  // ---------- word explanations: one schema for Claude, Gemini and Chrome's model ----------
  // The model fills the fields in this order, so who-can-you-say-it-to and the example's
  // audience are decided before the example is written. The ratings are about the phrase
  // itself (if you said it), not about this scene, which is usually casual.
  const AUDIENCE = ['◎', '○', '△', '×'];
  const EXAMPLE_TO_JA = ['友人に', '同僚に', '上司に', '誰でも'];
  const EXAMPLE_TO_EN = ['friend', 'colleague', 'boss', 'anyone'];
  function lmSchema(l) {
    const enumOf = { toFriend: AUDIENCE, toColleague: AUDIENCE, toSuperior: AUDIENCE,
      exampleTo: langCode(l) === 'ja' ? EXAMPLE_TO_JA : EXAMPLE_TO_EN };
    const fields = ['meaning', 'usage', 'toFriend', 'toColleague', 'toSuperior', 'pattern', 'exampleTo', 'example', 'exampleJa'];
    return {
      type: 'object',
      properties: Object.fromEntries(fields.map(k => [k, enumOf[k] ? { type: 'string', enum: enumOf[k] } : { type: 'string' }])),
      required: fields,
      additionalProperties: false,
    };
  }
  const geminiSchema = s => ({ // Gemini's schema dialect
    type: 'OBJECT',
    properties: Object.fromEntries(s.required.map(k => [k, s.properties[k].enum ? { type: 'STRING', enum: s.properties[k].enum } : { type: 'STRING' }])),
    required: s.required,
    propertyOrdering: s.required,
  });
  function lmSystem(l) {
    if (langCode(l) === 'ja') {
      return 'あなたは日本人の英語学習者を助ける先生です。英語の字幕の1文（前後の文つき）と、その中の単語または熟語が与えられます。' +
        'その語を学ぶのに役立つ情報を答えてください。' +
        'meaning: この文での意味（日本語、20文字以内）。usage: この場面での使われ方・ニュアンス・話し手の気持ち（日本語、60文字以内）。' +
        'toFriend / toColleague / toSuperior: この場面に関係なく、この意味でのこの言い方を学習者自身が友人／同僚／上司など目上に言ってよいか' +
        '（◎自然 ○使える △避けた方が無難 ×失礼・不適切）。' +
        'pattern: よく使う形やコロケーション（英語、～で可変部分）。' +
        'exampleTo: 例文を言う相手。toFriend / toColleague / toSuperior で◎か○の相手から選ぶ（どの相手にも自然なら 誰でも）。' +
        'example: patternを使い、exampleTo の相手に言う短く自然な英語の例文。exampleJa: その日本語訳。';
    }
    const name = LANGS[l][1];
    return `You are a teacher helping a ${name} speaker learn English. You get one line of English subtitles (with the lines around it) and a word or phrase in it. ` +
      'Answer with what helps them learn it. ' +
      `meaning: what it means in this line (in ${name}, a few words). usage: how it is used here: the nuance and the speaker's feeling (in ${name}, one short sentence). ` +
      'toFriend / toColleague / toSuperior: regardless of this scene, could the learner themself say this, in this sense, to a friend / a colleague / a boss or someone senior ' +
      '(◎ natural, ○ fine, △ better avoided, × rude or inappropriate). ' +
      'pattern: a common form or collocation (in English, ~ for the part that changes). ' +
      'exampleTo: who the example is said to, chosen from those rated ◎ or ○ (anyone, if it is natural with everyone). ' +
      `example: a short, natural English example using the pattern, said to exampleTo. exampleJa: its ${name} translation.`;
  }
  function contextPrompt(l, prev, line, next, target) {
    const [p, c, n, t] = langCode(l) === 'ja' ? ['前の文', '文', '次の文', '対象'] : ['Previous line', 'Line', 'Next line', 'Target'];
    return (prev ? `${p}: ${prev}\n` : '') + `${c}: ${line}\n` + (next ? `${n}: ${next}\n` : '') + `${t}: ${target}`;
  }

  // ---------- keyboard shortcuts ----------
  const SHORTCUT_MAP = {
    Comma: 'prev',
    Period: 'again',
    Slash: 'next',
    KeyE: 'en',
    KeyQ: 'q',
    KeyP: 'p',
    KeyJ: 'j',
    KeyR: 'r',
    BracketLeft: 'offMinus',
    BracketRight: 'offPlus',
  };

  function resolveShortcut(ev) {
    if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return null;
    const t = ev.target;
    const tag = (t && t.tagName) || '';
    if (/^(?:INPUT|TEXTAREA|SELECT)$/i.test(tag) || (t && t.isContentEditable)) return null;
    return SHORTCUT_MAP[ev.code] || null;
  }

  const api = {
    detectSite, extractYoutubeId, extractPrimeId,
    classifyYouTubeTimedtextUrl, stripYouTubeTlang, isLikelyEnglishCues,
    parseClock, parseVTT, parseSRT, parseTTML, parseYouTubeJson3, parseYouTubeXml, splitLongCues, parseSubtitles,
    applyOffset, decodeSubtitleBuffer, alignCues,
    isGzipBytes, isZipBytes, extractSubtitleFromZip, extractSubtitleFromBytes, stripSubtitleAds,
    parseTitleQuery, pickImdbSuggestion, normalizeStremioSubtitles, normalizeOpenSubtitlesRest, rankSubtitleCandidates,
    fnv1a, translationCacheKey, planTranslationBatch,
    literalSchema, geminiLiteralSchema, literalSystem, literalPrompt, parseJsonLoose, parseLiteralResponse, isReloadedError, formatContextError,
    SHORTCUT_MAP, resolveShortcut,
    tokenize, lemmas, lookupWord, lookupPhrase, cleanText, stripSdh,
    LANGS, langCode, chromeLang, netflixLang, guessLang, lmSchema, geminiSchema, lmSystem, contextPrompt, EXAMPLE_TO_EN,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.NDS = api;
})(typeof self !== 'undefined' ? self : this);
