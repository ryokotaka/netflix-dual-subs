const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const N = require('../ext/lib.js');
const dict = require('../ext/dict.json');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ---------- 1. Existing phrase lookup, lemmas & dictionary ----------
test('phrase and word lookup (idioms, separable phrasal verbs, inflections)', () => {
  const look = (s, w) => {
    const ws = N.tokenize(s).filter(t => t.w).map(t => t.w);
    const i = ws.indexOf(w);
    return { p: N.lookupPhrase(dict, ws, i), x: N.lookupWord(dict, ws[i]) };
  };
  assert.equal(look('We need to figure it out before Friday.', 'figure').p.head, 'figure out');
  assert.equal(look('We need to figure it out before Friday.', 'out').p.head, 'figure out');
  assert.equal(look("I'm figuring out the API.", 'figuring').p.head, 'figure out');
  assert.equal(look('He gave up on the startup.', 'gave').p.head, 'give up');
  assert.equal(look("Don't freak out, okay?", 'out').p.head, 'freak out');
  assert.equal(look('She came up with a better idea.', 'came').p.head, 'come up with');
  assert.equal(look("By the way, where's Richard?", 'way').p.head, 'by the way');
  assert.equal(look("I'm really looking forward to it.", 'looking').p.head, 'look forward to');
  assert.equal(look('We have to get rid of the old servers.', 'rid').p.head, 'get rid of');
  assert.equal(look("You were talkin' about the pivot.", 'talkin').x.head, 'talk');
  assert.equal(look("They're running out of money.", 'running').p.head, 'run out of');
  assert.equal(look("It's kind of weird.", 'kind').p.head, 'kind of');
  assert.equal(look("He's the smartest guy.", 'smartest').x.head, 'smart');
  assert.equal(look('We shipped it yesterday.', 'shipped').x.head, 'ship');
});

// ---------- 2. SDH cleanup ----------
test('SDH stripping (sound effects, speaker names, lyrics)', () => {
  assert.equal(N.stripSdh('[indistinct chattering, giggling]'), '');
  assert.equal(N.stripSdh('-[Maya] What, Dad?\n-Is something wrong?'), '-What, Dad?\n-Is something wrong?');
  assert.equal(N.stripSdh('-Hey!\n-[sighs]'), 'Hey!');
  assert.equal(N.stripSdh('♪ La la la, la la ♪'), '');
  assert.equal(N.stripSdh('SAM: We need a backup plan.'), 'We need a backup plan.');
  assert.equal(N.stripSdh('Ugh! (laughs) Okay, hang on!'), 'Ugh! Okay, hang on!');
  assert.equal(N.stripSdh("I'm fine."), "I'm fine.");
  assert.equal(N.stripSdh('[Alex] No!'), 'No!');
});

// ---------- 3. Subtitle parsers: VTT, SRT, TTML/DFXP, YouTube JSON3 & XML ----------
test('parseVTT handles WebVTT headers, NOTE/STYLE blocks, inline timestamps, and entities', () => {
  const vtt = `\uFEFFWEBVTT\n\nNOTE comment block\n\nSTYLE\n::cue { color: white; }\n\n1\n00:00:01.000 --> 00:00:03.500 position:50%\nHello <00:00:01.500><c><i>there</i></c>.\nNice to meet you.\n\n2\n00:01:02.250 --> 00:01:04.000\nBy the way &amp; stuff`;
  const cues = N.parseVTT(vtt);
  assert.deepEqual(cues, [
    { start: 1000, end: 3500, text: 'Hello there.\nNice to meet you.' },
    { start: 62250, end: 64000, text: 'By the way & stuff' },
  ]);
  assert.deepEqual(N.parseSubtitles(vtt), cues);
});

test('parseSRT handles BOM, CRLF, comma timestamps, HTML & ASS override tags', () => {
  const srt = '\uFEFF1\r\n00:00:01,250 --> 00:00:04,000\r\n{\\an8}<i>Musicians don\'t retire.</i>\r\nThey stop when there\'s no more music.\r\n\r\n2\r\n00:00:05,500 --> 00:00:07,200 X1:0\r\n<font color="#ffff00">-Hi!\r\n-Welcome aboard.</font>\r\n';
  const cues = N.parseSRT(srt);
  assert.deepEqual(cues, [
    { start: 1250, end: 4000, text: "Musicians don't retire.\nThey stop when there's no more music." },
    { start: 5500, end: 7200, text: '-Hi!\n-Welcome aboard.' },
  ]);
  assert.deepEqual(N.parseSubtitles(srt), cues);
});

test('parseTTML handles Netflix tickRate, Prime Video SMPTE frameRate, dur, namespaces, ruby & same-time merging', () => {
  const nfTtml = `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:tickRate="10000000"><body><div><p begin="10000000t" end="35000000t" region="r">Hello<br/><span style="s1">there</span></p><p begin="00:00:05.000" end="00:00:06.000">こんにちは</p></div></body></tt>`;
  assert.deepEqual(N.parseTTML(nfTtml), [
    { start: 1000, end: 3500, text: 'Hello\nthere' },
    { start: 5000, end: 6000, text: 'こんにちは' },
  ]);

  // Amazon Prime Video TTML2: SMPTE HH:MM:SS:FF, dur attribute, tt: namespace, ruby furigana, identical start/end lines
  const pvTtml = `<tt:tt xmlns:tt="http://www.w3.org/ns/ttml" xmlns:ttp="http://www.w3.org/ns/ttml#parameter" xmlns:tts="http://www.w3.org/ns/ttml#styling" ttp:frameRate="24">
    <tt:body><tt:div>
      <tt:p begin="00:00:02:12" end="00:00:05:00">First line</tt:p>
      <tt:p begin="00:00:02:12" end="00:00:05:00">Second line</tt:p>
      <tt:p begin="00:00:06.000" dur="2.5s">I&#39;m <tt:span tts:ruby="base">ready</tt:span><tt:span tts:ruby="text">レディ</tt:span>!</tt:p>
    </tt:div></tt:body></tt:tt>`;
  const pvCues = N.parseSubtitles(pvTtml);
  assert.deepEqual(pvCues, [
    { start: 2500, end: 5000, text: 'First line\nSecond line' },
    { start: 6000, end: 8500, text: "I'm ready!" },
  ]);
});

test('parseYouTubeJson3 handles manual and overlapping ASR captions cleanly', () => {
  const json3 = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
      { tStartMs: 1000, dDurationMs: 5000, segs: [{ utf8: 'So basically ' }, { utf8: 'what we did' }] },
      { tStartMs: 3200, dDurationMs: 4000, segs: [{ utf8: 'was rewrite the scheduler.' }] },
      { tStartMs: 8000, dDurationMs: 2500, segs: [{ utf8: 'And it&#39;s way faster.' }] },
    ],
  });
  const cues = N.parseSubtitles(json3);
  assert.deepEqual(cues, [
    { start: 1000, end: 3200, text: 'So basically what we did' }, // clamped to next cue's start
    { start: 3200, end: 7200, text: 'was rewrite the scheduler.' },
    { start: 8000, end: 10500, text: "And it's way faster." },
  ]);

  // Long multi-sentence ASR block gets cleanly split into concise sequential cues
  const longSplit = N.splitLongCues([
    { start: 1000, end: 9000, text: 'The business is making around five million dollars a year now. So we invited him back onto the channel to break down how it all started.' },
  ], 95);
  assert.equal(longSplit.length, 2);
  assert.equal(longSplit[0].text, 'The business is making around five million dollars a year now.');
  assert.equal(longSplit[1].text, 'So we invited him back onto the channel to break down how it all started.');
  assert.equal(longSplit[0].start, 1000);
  assert.equal(longSplit[0].end, longSplit[1].start);
  assert.equal(longSplit[1].end, 9000);
});

test('parseYouTubeXml handles both legacy <text> (double-escaped) and modern srv3 <p t d>', () => {
  const legacyXml = `<?xml version="1.0" encoding="utf-8" ?><transcript><text start="1.5" dur="2.5">It&amp;#39;s a wrap &amp;amp; go</text><text start="4.0" dur="3.0">Next line</text></transcript>`;
  assert.deepEqual(N.parseSubtitles(legacyXml), [
    { start: 1500, end: 4000, text: "It's a wrap & go" },
    { start: 4000, end: 7000, text: 'Next line' },
  ]);

  const srv3Xml = `<timedtext format="3"><body><p t="2000" d="4000"><s>First </s><s>segment</s></p><p t="3500" d="2500"><s>Second segment</s></p></body></timedtext>`;
  assert.deepEqual(N.parseSubtitles(srv3Xml), [
    { start: 2000, end: 3500, text: 'First segment' },
    { start: 3500, end: 6000, text: 'Second segment' },
  ]);
});

test('alignCues aligns overlapping cues accurately', () => {
  const en = [{ start: 1000, end: 3500, text: 'a' }, { start: 5000, end: 6000, text: 'b' }, { start: 9000, end: 9500, text: 'c' }];
  const ja = [{ start: 900, end: 3400, text: 'あ' }, { start: 4900, end: 6100, text: 'い' }];
  assert.deepEqual(N.alignCues(en, ja), ['あ', 'い', '']);
});

test('applyOffset shifts timing safely and clamps negative timestamps to 0', () => {
  const base = [{ start: 300, end: 2000, text: 'Hi' }, { start: 5000, end: 7000, text: 'There' }];
  const shiftedPlus = N.applyOffset(base, 500);
  assert.equal(shiftedPlus[0].start, 800);
  assert.equal(shiftedPlus[0].end, 2500);
  assert.equal(shiftedPlus[0].rawStart, 300);

  const shiftedMinus = N.applyOffset(shiftedPlus, -1000);
  assert.equal(shiftedMinus[0].start, 0);
  assert.equal(shiftedMinus[0].end, 1000);
  assert.equal(shiftedMinus[1].start, 4000);
  assert.equal(shiftedMinus[1].end, 6000);
});

test('decodeSubtitleBuffer handles UTF-8 BOM, UTF-16LE BOM, and Windows-1252', () => {
  const utf8Bom = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nCafé\n', 'utf8')]);
  assert.equal(N.decodeSubtitleBuffer(utf8Bom), '1\n00:00:01,000 --> 00:00:02,000\nCafé\n');

  const utf16le = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from('Hello', 'utf16le')]);
  assert.equal(N.decodeSubtitleBuffer(utf16le), 'Hello');

  // Windows-1252 smart apostrophe 0x92 + é 0xE9
  const win1252 = Uint8Array.from([0x43, 0x61, 0x66, 0xE9, 0x92, 0x73]);
  assert.equal(N.decodeSubtitleBuffer(win1252), 'Café’s');
});

// ---------- 4. Platform & video ID detection ----------
test('detectSite, extractYoutubeId, extractPrimeId cover Netflix, YouTube, Prime Video & demo', () => {
  assert.equal(N.detectSite('https://www.netflix.com/watch/80000001'), 'netflix');
  assert.equal(N.detectSite('http://127.0.0.1:12345/watch/80000001'), 'netflix');
  assert.equal(N.detectSite('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'youtube');
  assert.equal(N.detectSite('https://m.youtube.com/shorts/abcDEF12345'), 'youtube');
  assert.equal(N.detectSite('https://www.amazon.co.jp/gp/video/detail/B017972C4Y/ref=atv_dp'), 'prime');
  assert.equal(N.detectSite('https://www.primevideo.com/detail/0J1234567890ABCDEF/'), 'prime');
  assert.equal(N.detectSite('https://www.amazon.com/dp/B017972C4Y'), 'prime');
  assert.equal(N.detectSite('https://example.com/'), 'unknown');

  assert.equal(N.extractYoutubeId('https://www.youtube.com/watch?v=abc123XYZ_-&t=42s'), 'abc123XYZ_-');
  assert.equal(N.extractYoutubeId('https://www.youtube.com/live/LiveId_1234'), 'LiveId_1234');
  assert.equal(N.extractYoutubeId('https://www.youtube.com/shorts/Short_9876'), 'Short_9876');
  assert.equal(N.extractYoutubeId('https://www.youtube.com/'), null);

  assert.equal(N.extractPrimeId('https://www.amazon.co.jp/gp/video/detail/B017972C4Y/ref=atv_hm'), 'B017972C4Y');
  assert.equal(N.extractPrimeId('https://www.primevideo.com/region/fe/detail/0ABC1234DEF/'), '0ABC1234DEF');
  assert.equal(N.extractPrimeId('https://www.amazon.co.jp/dp/B017972C4Y?gti=amzn1.dv.gti.123'), 'B017972C4Y');
  assert.equal(N.extractPrimeId('https://www.amazon.co.jp/gp/video/watch?gti=amzn1.dv.gti.999'), 'amzn1.dv.gti.999');
});

// ---------- 5. Literal Japanese translation batching, prompt, response parsing & caching ----------
test('literal translation prompt, schemas, and JSON response parsing', () => {
  const schema = N.literalSchema();
  assert.equal(schema.type, 'object');
  assert.equal(schema.properties.items.type, 'array');

  const gSchema = N.geminiLiteralSchema();
  assert.equal(gSchema.type, 'OBJECT');
  assert.equal(gSchema.properties.items.type, 'ARRAY');

  const sysJa = N.literalSystem('ja');
  assert.match(sysJa, /直訳の日本語/);
  const sysEs = N.literalSystem('es');
  assert.match(sysEs, /literal Spanish/);

  const prompt = N.literalPrompt('ja', ['Trust me, I can pull it off.', '-Ready?\n-Always.'], ['Previous context line']);
  assert.match(prompt, /\[context\]/);
  assert.match(prompt, /0: Trust me, I can pull it off\./);
  assert.match(prompt, /1: -Ready\? \\n -Always\./);

  const parsed = N.parseLiteralResponse('```json\n{"items":[{"i":1,"t":"-準備はいい？ \\n -いつでも。"},{"i":0,"t":"信じて、私ならそれをうまくやり遂げられる。"}]}\n```', 2);
  assert.deepEqual(parsed, [
    '信じて、私ならそれをうまくやり遂げられる。',
    '-準備はいい？\n-いつでも。',
  ]);
});

test('translationCacheKey is deterministic and context-sensitive', () => {
  const k1 = N.translationCacheKey('pv:B017972C4Y', 'ja', 'lit:claude', 'I can pull it off.', 'Are you sure?');
  const k2 = N.translationCacheKey('pv:B017972C4Y', 'ja', 'lit:claude', '  I can pull it off. ', 'Are you sure?');
  const k3 = N.translationCacheKey('pv:B017972C4Y', 'ja', 'lit:claude', 'I can pull it off.', 'Different scene.');
  const k4 = N.translationCacheKey('yt:abc123', 'ja', 'lit:claude', 'I can pull it off.', 'Are you sure?');
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
});

test('planTranslationBatch respects startIdx, lookahead window, maxItems, and maxChars', () => {
  const cues = Array.from({ length: 60 }, (_, i) => ({
    en: `Line number ${i} with some spoken English words here.`,
    jaLit: i === 10 ? 'already cached' : '',
  }));

  // Starts at idx 8, stops at already-translated idx 10
  assert.deepEqual(N.planTranslationBatch(cues, 8, { field: 'jaLit', maxItems: 20, lookahead: 30 }), [8, 9]);

  // Starts at idx 10 (translated), picks 11..30 (20 items)
  const b2 = N.planTranslationBatch(cues, 10, { field: 'jaLit', maxItems: 20, lookahead: 30 });
  assert.equal(b2[0], 11);
  assert.equal(b2.length, 20);

  // Lookahead stops within [from, from + lookahead)
  for (let i = 50; i < 60; i++) cues[i].jaLit = 'done';
  assert.deepEqual(N.planTranslationBatch(cues, 50, { field: 'jaLit', lookahead: 10 }), []);
  // Infinite lookahead wraps around to earlier untranslated cues (idx 0)
  assert.equal(N.planTranslationBatch(cues, 50, { field: 'jaLit', lookahead: Infinity })[0], 0);
});

// ---------- 6. Manifest V3 & JS syntax validation ----------
test('manifest.json is valid MV3 with required hosts, scripts, resources, and pinned key', () => {
  const extDir = path.resolve(__dirname, '../ext');
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.key && manifest.key.length > 100, 'pinned extension key must be preserved');
  assert.ok(manifest.background && manifest.background.service_worker === 'background.js');

  const requiredMatches = [
    'https://www.netflix.com/*',
    '*://*.youtube.com/*',
    '*://*.amazon.co.jp/*',
    '*://*.primevideo.com/*',
    '*://*.amazon.com/*',
  ];
  for (const m of requiredMatches) {
    assert.ok(manifest.host_permissions.includes(m), `host_permissions missing ${m}`);
    assert.ok(manifest.web_accessible_resources[0].matches.includes(m), `web_accessible_resources missing ${m}`);
    for (const cs of manifest.content_scripts) {
      assert.ok(cs.matches.includes(m), `content_script missing ${m}`);
    }
  }

  // Verify every referenced file exists on disk
  const referenced = [
    manifest.background.service_worker,
    manifest.options_ui.page,
    ...manifest.content_scripts.flatMap(cs => [...(cs.js || []), ...(cs.css || [])]),
    ...manifest.web_accessible_resources.flatMap(r => r.resources || []),
  ];
  for (const rel of referenced) {
    assert.ok(fs.existsSync(path.join(extDir, rel)), `missing file referenced in manifest: ${rel}`);
  }

  // Syntax-check all JS files in ext/
  for (const file of fs.readdirSync(extDir).filter(f => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(extDir, file), 'utf8');
    new vm.Script(src, { filename: file });
  }

  // Verify zero-key subtitle search/download host_permissions and scripting permission are present
  assert.ok(manifest.permissions.includes('scripting'), 'permissions missing scripting for auto-reattach on reload');
  for (const h of [
    'https://v3.sg.media-imdb.com/*',
    'https://opensubtitles-v3.strem.io/*',
    'https://*.strem.io/*',
    'https://rest.opensubtitles.org/*',
    'https://dl.opensubtitles.org/*',
  ]) {
    assert.ok(manifest.host_permissions.includes(h), `host_permissions missing ${h}`);
  }
});

// ---------- 7. Title cleanup, IMDb suggestion picking, subtitle ranking, ad stripping ----------
test('parseTitleQuery cleans Japanese/English Prime Video badges and extracts season/episode/year', () => {
  assert.deepEqual(N.parseTitleQuery('マイ・インターン (字幕版)'), {
    imdbId: null, cleanTitle: 'マイ・インターン', displayQuery: 'マイ・インターン',
    season: null, episode: null, year: null, isSeries: false,
  });
  assert.deepEqual(N.parseTitleQuery('The Intern [4K] (吹替版) - Amazon Prime Video'), {
    imdbId: null, cleanTitle: 'The Intern', displayQuery: 'The Intern',
    season: null, episode: null, year: null, isSeries: false,
  });
  assert.deepEqual(N.parseTitleQuery('Breaking Bad - Season 1, Ep. 1 Pilot'), {
    imdbId: null, cleanTitle: 'Breaking Bad', displayQuery: 'Breaking Bad S01E01',
    season: 1, episode: 1, year: null, isSeries: true,
  });
  assert.deepEqual(N.parseTitleQuery('ザ・ボーイズ シーズン2、エピソード3 (字幕版)'), {
    imdbId: null, cleanTitle: 'ザ・ボーイズ', displayQuery: 'ザ・ボーイズ S02E03',
    season: 2, episode: 3, year: null, isSeries: true,
  });
  assert.deepEqual(N.parseTitleQuery('The Intern (2015)'), {
    imdbId: null, cleanTitle: 'The Intern', displayQuery: 'The Intern',
    season: null, episode: null, year: 2015, isSeries: false,
  });
  assert.equal(N.parseTitleQuery('tt2361509').imdbId, 'tt2361509');
});

test('pickImdbSuggestion selects the right movie vs series candidate', () => {
  const sample = {
    d: [
      { id: 'tt4533020', l: 'The Intern', qid: 'short', y: 2015, rank: 900000 },
      { id: 'tt2361509', l: 'The Intern', qid: 'movie', y: 2015, rank: 1633 },
      { id: 'tt43741215', l: 'The Intern', qid: 'movie', y: 2026, rank: 17467 },
    ],
  };
  const pick = N.pickImdbSuggestion(sample, N.parseTitleQuery('The Intern'));
  assert.equal(pick.imdbId, 'tt2361509');
  assert.equal(pick.title, 'The Intern');
  assert.equal(pick.year, 2015);
  assert.equal(pick.type, 'movie');
});

test('normalizeStremioSubtitles, normalizeOpenSubtitlesRest, rankSubtitleCandidates & stripSubtitleAds', () => {
  const stremio = N.normalizeStremioSubtitles({
    subtitles: [
      { id: '1', lang: 'jpn', url: 'https://subs5.strem.io/jp', subtitleFileName: 'intern.jp.srt' },
      { id: '2', lang: 'eng', url: 'https://subs5.strem.io/cam', subtitleFileName: 'The.Intern.CAM.srt', fpsMilli: 25000 },
      { id: '3', lang: 'eng', url: 'https://subs5.strem.io/bluray', subtitleFileName: 'The.Intern.2015.BluRay.SPARKS.srt', releaseGroup: 'SPARKS', fpsMilli: 23976 },
      { id: '4', lang: 'eng', url: 'https://subs5.strem.io/amzn', subtitleFileName: 'The.Intern.2015.AMZN.WEB-DL.HI.srt', fpsMilli: 23976 },
    ],
  });
  assert.equal(stremio.length, 3);
  const rest = N.normalizeOpenSubtitlesRest([
    { IDSubtitleFile: '9', ISO639: 'en', SubFormat: 'srt', SubFileName: 'The.Intern.2015.BluRay.SPARKS.srt', SubDownloadLink: 'https://dl.opensubtitles.org/9.gz', MovieFPS: '23.976', SubDownloadsCnt: '12000', SubHearingImpaired: '0' },
    { IDSubtitleFile: '10', ISO639: 'en', SubFormat: 'srt', SubFileName: 'The.Intern.2015.WEB-DL.srt', SubDownloadLink: 'https://dl.opensubtitles.org/10.gz', MovieFPS: '23.976', SubDownloadsCnt: '5000', SubHearingImpaired: '0' },
  ]);
  const ranked = N.rankSubtitleCandidates([...stremio, ...rest], 8);
  assert.equal(ranked.length, 4, 'dedupes duplicate release filename');
  assert.equal(ranked[0].id, 'stremio:4', 'AMZN 23.98fps ranks first');
  assert.equal(ranked[ranked.length - 1].id, 'stremio:2', 'CAM release ranks last');
  assert.match(ranked[0].label, /AMZN.*23\.98fps.*HI/);

  const cleaned = N.stripSubtitleAds([
    { start: 6000, end: 12000, text: 'Watch Online Movies and Series for FREE\nwww.osdb.link/lm' },
    { start: 74000, end: 77000, text: 'Freud said, "love and work."' },
    { start: 6000000, end: 6005000, text: 'Support us and become VIP member' },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].text, 'Freud said, "love and work."');
});

// Helper to construct a minimal valid ZIP buffer (STORE or DEFLATE) for testing
function makeTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawBuf = Buffer.from(e.content, 'utf8');
    const method = e.deflate ? 8 : 0;
    const compBuf = e.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractSubtitleFromBytes handles GZIP and ZIP (STORE & DEFLATE, skips __MACOSX)', async () => {
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nFreud said, love and work.\n';

  // GZIP
  const gz = zlib.gzipSync(Buffer.from(srt, 'utf8'));
  assert.equal(N.isGzipBytes(gz), true);
  const gzOut = await N.extractSubtitleFromBytes(gz, 'the-intern.srt.gz');
  assert.equal(gzOut.name, 'the-intern.srt');
  assert.equal(gzOut.text, srt);

  // ZIP (DEFLATE + ignores __MACOSX & .nfo)
  const zip = makeTestZip([
    { name: '__MACOSX/._the-intern.srt', content: 'junk', deflate: false },
    { name: 'readme.nfo', content: 'info', deflate: false },
    { name: 'subs/The.Intern.2015.en.srt', content: srt, deflate: true },
  ]);
  assert.equal(N.isZipBytes(zip), true);
  const zipOut = await N.extractSubtitleFromBytes(zip, 'archive.zip');
  assert.equal(zipOut.name, 'The.Intern.2015.en.srt');
  assert.equal(zipOut.text, srt);
});

test('resolveShortcut handles KeyE toggle, ignores inputs/modifiers, and avoids native player keys', () => {
  assert.equal(N.resolveShortcut({ code: 'KeyE', target: { tagName: 'BODY' } }), 'en');
  assert.equal(N.resolveShortcut({ code: 'KeyE', shiftKey: true, target: { tagName: 'DIV' } }), 'en');
  assert.equal(N.resolveShortcut({ code: 'KeyE', ctrlKey: true, target: { tagName: 'BODY' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', metaKey: true, target: { tagName: 'BODY' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', altKey: true, target: { tagName: 'BODY' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', target: { tagName: 'INPUT' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', target: { tagName: 'TEXTAREA' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', target: { tagName: 'SELECT' } }), null);
  assert.equal(N.resolveShortcut({ code: 'KeyE', target: { tagName: 'DIV', isContentEditable: true } }), null);

  // Verify no collision with common native player shortcuts
  for (const nativeCode of ['Space', 'KeyK', 'KeyL', 'KeyF', 'KeyM', 'KeyC', 'KeyT', 'KeyI', 'Semicolon', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
    assert.equal(N.SHORTCUT_MAP[nativeCode], undefined, `shortcut collides with native key ${nativeCode}`);
  }
});

test('classifyYouTubeTimedtextUrl, stripYouTubeTlang, and isLikelyEnglishCues guard against lang=en&tlang=ja', () => {
  const jaAuto = N.classifyYouTubeTimedtextUrl('https://www.youtube.com/api/timedtext?v=abc123&lang=en&tlang=ja&pot=XYZ&fmt=json3');
  assert.equal(jaAuto.videoId, 'abc123');
  assert.equal(jaAuto.lang, 'en');
  assert.equal(jaAuto.tlang, 'ja');
  assert.equal(jaAuto.effectiveLang, 'ja');
  assert.equal(jaAuto.isEnglish, false, 'lang=en&tlang=ja must NEVER be classified as English');
  assert.equal(jaAuto.canStripTlangForEn, true, 'should flag that stripping tlang yields signed English URL');

  const stripped = N.stripYouTubeTlang('https://www.youtube.com/api/timedtext?v=abc123&lang=en&tlang=ja&pot=XYZ&fmt=json3');
  assert.equal(new URL(stripped).searchParams.get('tlang'), null);
  assert.equal(new URL(stripped).searchParams.get('lang'), 'en');
  assert.equal(new URL(stripped).searchParams.get('pot'), 'XYZ');
  assert.equal(N.classifyYouTubeTimedtextUrl(stripped).isEnglish, true);

  const manualJa = N.classifyYouTubeTimedtextUrl('https://www.youtube.com/api/timedtext?v=abc123&lang=ja&fmt=json3');
  assert.equal(manualJa.isEnglish, false);
  assert.equal(manualJa.canStripTlangForEn, false);

  // Content safeguard rejects Japanese text even when it contains English acronyms like ARR
  assert.equal(N.isLikelyEnglishCues([{ text: 'イライジャ、1年かそれ以上前にも話したのを覚えているよ。' }]), false);
  assert.equal(N.isLikelyEnglishCues([{ text: 'ビジネスは年間5M ARRを売り上げています。' }]), false);
  assert.equal(N.isLikelyEnglishCues([{ text: 'I remember talking to you a year ago when you called from your car.' }]), true);
});

test('parseJsonLoose and formatContextError handle fenced JSON and actionable error reasons', () => {
  assert.deepEqual(N.parseJsonLoose('{"meaning":"集まる"}'), { meaning: '集まる' });
  assert.deepEqual(N.parseJsonLoose('```json\n{"meaning":"集まる"}\n```'), { meaning: '集まる' });
  assert.deepEqual(N.parseJsonLoose('Here is the JSON:\n{"meaning":"収束する"}\nHope this helps!'), { meaning: '収束する' });
  assert.throws(() => N.parseJsonLoose('not json at all'));

  const rel = N.formatContextError(new Error('extension reloaded'), 'Claude', true);
  assert.match(rel.text, /再読み込み ⌘R/);
  assert.equal(rel.showSettings, false);

  const inv = N.formatContextError(new Error('Extension context invalidated.'), 'Claude', false);
  assert.match(inv.text, /Reload this tab/i);

  const e404 = N.formatContextError(new Error('HTTP 404 model not found'), 'Gemini', true);
  assert.match(e404.text, /モデルが見つかりません/);
  assert.equal(e404.showSettings, true);

  const e401 = N.formatContextError(new Error('HTTP 401 unauthorized'), 'Claude', true);
  assert.match(e401.text, /APIキーが無効/);
  assert.equal(e401.showSettings, true);

  const nano = N.formatContextError(new Error('nano unavailable'), 'AI', true);
  assert.match(nano.text, /内蔵AIは利用できません/);
  assert.equal(nano.showSettings, true);

  const net = N.formatContextError(new Error('TypeError: Failed to fetch'), 'Claude', true);
  assert.match(net.text, /ネットワーク/);
});

test('background.js gemini() automatically retries once after HTTP 404 retired model', async () => {
  const vm = require('node:vm');
  const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'ext', 'background.js'), 'utf8');
  const store = { nds_gemini_model: 'models/gemini-old-retired-flash-lite', nds_gemini_thinking: {} };
  const calls = [];
  let msgHandler = null;
  const sandbox = {
    self: { NDS: N },
    console,
    URL,
    TextEncoder,
    TextDecoder,
    btoa: s => Buffer.from(s, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    importScripts: () => {},
    keystore: {
      get: async k => (k === 'gemini' ? 'test-gemini-key' : ''),
      set: async () => {},
      updateFlag: async () => {},
    },
    indexedDB: { open: () => ({}) },
    chrome: {
      runtime: {
        onMessage: { addListener: fn => { msgHandler = fn; } },
        onInstalled: { addListener: () => {} },
        openOptionsPage: () => {},
        getURL: p => p,
      },
      storage: {
        local: {
          get: async keys => {
            const ks = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(ks.filter(k => k in store).map(k => [k, store[k]]));
          },
          set: async obj => { Object.assign(store, obj); },
          remove: async keys => { for (const k of [].concat(keys)) delete store[k]; },
        },
      },
      alarms: { get: async () => ({}), create: () => {}, onAlarm: { addListener: () => {} } },
      downloads: { setUiOptions: async () => {}, download: async () => 1, erase: async () => {}, onChanged: { addListener: () => {}, removeListener: () => {} } },
    },
    fetch: async url => {
      calls.push(url);
      if (url.includes('gemini-old-retired-flash-lite')) {
        return { ok: false, status: 404, text: async () => '{"error":{"message":"not found"}}' };
      }
      if (url.includes('models?pageSize=200')) {
        return { ok: true, status: 200, json: async () => ({ models: [{ name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] }] }) };
      }
      if (url.includes('gemini-3.1-flash-lite:generateContent')) {
        return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"meaning":"収束する"}' }] } }] }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  };
  vm.runInNewContext(bgSrc, sandbox);
  const res = await new Promise(resolve => {
    msgHandler({ type: 'gemini', system: 'sys', prompt: 'p', schema: N.geminiSchema(N.lmSchema('ja')) }, {}, resolve);
  });
  assert.equal(res.ok, true, 'gemini() should succeed after automatic 404 retry');
  assert.equal(res.text, '{"meaning":"収束する"}');
  assert.equal(store.nds_gemini_model, 'models/gemini-3.1-flash-lite');
  assert.equal(calls.length, 3, 'should hit retired model -> list models -> retry fresh model');
});

test('isReloadedError, inject.js idempotency, and background.js onInstalled auto-reattach', async () => {
  const vm = require('node:vm');
  assert.equal(N.isReloadedError(new Error('extension reloaded')), true);
  assert.equal(N.isReloadedError(new Error('Extension context invalidated.')), true);
  assert.equal(N.isReloadedError(new Error('Could not establish connection. Receiving end does not exist.')), true);
  assert.equal(N.isReloadedError(new Error('HTTP 429 rate limit')), false);

  // 1) inject.js idempotency on YouTube: running twice must not double-wrap fetch/XHR and must rescan
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'ext', 'inject.js'), 'utf8');
  const posted = [];
  let rescanCalled = 0;
  function FakeXHR() {}
  FakeXHR.prototype.open = function () {};
  FakeXHR.prototype.send = function () {};
  const win = {
    location: { hostname: 'www.youtube.com', origin: 'https://www.youtube.com', href: 'https://www.youtube.com/watch?v=abc123def45', pathname: '/watch' },
    fetch: async () => ({ ok: true, clone: () => ({ text: async () => '' }), text: async () => '' }),
    XMLHttpRequest: FakeXHR,
    addEventListener: () => {},
    postMessage: m => posted.push(m),
    ytInitialPlayerResponse: {
      videoDetails: { videoId: 'abc123def45', title: 'Test Video' },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?v=abc123def45&lang=en' }] } },
    },
  };
  win.window = win;
  const ctx = {
    window: win,
    location: win.location,
    URL,
    document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    XMLHttpRequest: FakeXHR,
    performance: { getEntriesByType: () => [] },
    setInterval: () => 1,
    setTimeout: () => 1,
    console: { log: () => {}, warn: () => {} },
  };
  vm.runInNewContext(injectSrc, ctx);
  const fetchAfterFirst = win.fetch;
  const openAfterFirst = FakeXHR.prototype.open;
  const origRescan = win.__ndsRescan;
  assert.equal(typeof origRescan, 'function');
  win.__ndsRescan = () => { rescanCalled++; origRescan(); };
  vm.runInNewContext(injectSrc, ctx);
  assert.equal(win.fetch, fetchAfterFirst, 'fetch must not be double-wrapped on re-injection');
  assert.equal(FakeXHR.prototype.open, openAfterFirst, 'XHR.open must not be double-wrapped on re-injection');
  assert.equal(rescanCalled, 1, 'second injection must call __ndsRescan()');
  assert.ok(posted.some(m => m.__nds === 'tracks' && m.movieId === 'yt:abc123def45'), 'rescan must emit tracks');

  // 2) background.js onInstalled reattaches open tabs cleanly and ignores discarded/restricted tabs silently
  const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'ext', 'background.js'), 'utf8');
  let installedFn = null;
  const cssCalls = [], scriptCalls = [], warns = [];
  const bgSandbox = {
    self: { NDS: N },
    console: { log: () => {}, warn: (...a) => warns.push(a), error: (...a) => warns.push(a) },
    URL, TextEncoder, TextDecoder, btoa: s => Buffer.from(s, 'binary').toString('base64'),
    setTimeout, clearTimeout, importScripts: () => {},
    keystore: { get: async () => '', set: async () => {}, updateFlag: async () => {} },
    indexedDB: { open: () => ({}) },
    chrome: {
      runtime: {
        onMessage: { addListener: () => {} },
        onInstalled: { addListener: fn => { installedFn = fn; } },
        openOptionsPage: () => {},
        getURL: p => p,
      },
      storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
      alarms: { get: async () => ({}), create: () => {}, onAlarm: { addListener: () => {} } },
      downloads: { setUiOptions: async () => {}, download: async () => 1, erase: async () => {}, onChanged: { addListener: () => {}, removeListener: () => {} } },
      tabs: {
        query: async () => [
          { id: 10, discarded: false },
          { id: 11, discarded: true },
          { id: 12, discarded: false },
        ],
      },
      scripting: {
        insertCSS: async opts => {
          if (opts.target.tabId === 12) throw new Error('Cannot access restricted tab');
          cssCalls.push(opts);
        },
        executeScript: async opts => { scriptCalls.push(opts); },
      },
    },
    fetch: async () => { throw new Error('offline'); },
  };
  vm.runInNewContext(bgSrc, bgSandbox);
  await installedFn({ reason: 'update' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(cssCalls.length, 1);
  assert.equal(cssCalls[0].target.tabId, 10);
  assert.equal(scriptCalls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(scriptCalls[0])), { target: { tabId: 10 }, files: ['inject.js'], world: 'MAIN' });
  assert.deepEqual(JSON.parse(JSON.stringify(scriptCalls[1])), { target: { tabId: 10 }, files: ['lib.js', 'content.js'], world: 'ISOLATED' });
  assert.equal(warns.length, 0, 'reattach must never emit console.warn/error');
});

(async () => {
  let passed = 0;
  for (const [name, fn] of tests) {
    await fn();
    passed++;
    console.log('✓', name);
  }
  console.log(`\nAll ${passed} test suites passed.`);
})().catch(err => {
  console.error(err);
  process.exit(1);
});
