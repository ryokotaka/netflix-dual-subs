# Netflix Dual Subs (Netflix · Amazon Prime Video · YouTube)

**A free, open-source take on the ~$40/yr language-learning extensions**, for English learners:
watch **Netflix**, **Amazon Prime Video** (`amazon.co.jp`, `primevideo.com`, `amazon.com`), and **YouTube**
with **English + literal Japanese (直訳日本語)** dual subtitles at the same time, click any word to see
what it means in that line, and review the words you looked up. **Works in 18 languages**, made first for
Japanese speakers.

Netflix・Amazon Prime Video・YouTube で英語を学ぶ日本語話者のための Chrome 拡張。映画字幕の過度な意訳・省略（「1秒4文字」）に頼らず、**英語＋直訳の日本語**の二重字幕で観ながら、単語クリックで文脈解説を確認し、調べた表現を復習できます。

![Clicking "pull" in the subtitle shows the idiom "pull off", what it means in this line, who you could say it to, and an example. English and Japanese subtitles at the bottom, the transcript on the right.](docs/screenshot-lookup.png)

## What it does

- **English + Literal Japanese (直訳日本語) dual subtitles** across **Netflix**, **Amazon Prime Video**, and **YouTube**:
  - Uses your configured AI key (Claude Haiku / Gemini) in batched chunks with local IndexedDB caching (rewinds, replays, and reloads cost **zero** extra requests) to generate concise literal Japanese that follows the English phrasing and idioms closely.
  - Works **out of the box with no API key** via fast machine-translation fallback (Google Translate → YouTube `tlang` → Chrome's built-in Translator).
- **External subtitle loader (`.srt` / `.vtt` / `.ttml`)** with drag-and-drop, timing offset controls (`±0.1s` / `±0.5s`, or `[` / `]`), and an **opaque dark subtitle backdrop + vertical position slider** — built specifically for Amazon Prime Video Japan titles that only have burned-in Japanese subtitles (`字幕版`) and no English CC track.
- **One-button English Show/Hide toggle (`EN` button / <kbd>E</kbd> key)** for **Japanese → English prediction practice**: hide the English line while keeping Literal Japanese visible (and blurring English in the transcript sidebar to prevent spoilers), then press <kbd>E</kbd> or click **`EN`** (in the sidebar header or the floating on-player pill) — even while paused — to check the English answer instantly with zero layout jump.
- **Full transcript sidebar**: click any line to jump straight to that moment.
- **Click a word** → its meaning *in this line*, who you can say it to (friend / colleague / boss), and an example. Idioms like *figure it out* and *pull it off* are recognized automatically.
- **Spaced-repetition review**: four kinds of questions, spaced 1 to 21 days apart.
- **Keyboard shortcuts**: <kbd>E</kbd> toggle English on/off · <kbd>,</kbd> previous line · <kbd>.</kbd> again · <kbd>/</kbd> next line · <kbd>R</kbd> repeat · <kbd>J</kbd> reveal translation · <kbd>Q</kbd> pause after each line · <kbd>P</kbd> panel · <kbd>[</kbd> / <kbd>]</kbd> subtitle offset `±0.1s`

**Free, no API key needed.** Optional: a Claude API key (Claude Haiku 5.5, ~$0.0002 a word lookup, ~$0.01–0.02 for a full movie in AI literal mode) or a free-tier Gemini API key.

![Review tab: a multiple-choice question on a saved phrase, answered.](docs/screenshot-review.png)

## Try it

1. Clone this repository (or download a release zip)
2. Open `chrome://extensions`, turn on **Developer mode** (top right)
3. **Load unpacked** → choose the `ext/` folder
4. Play any video on **Netflix**, **YouTube**, or **Amazon Prime Video**

<sub>Personal, non-commercial project, not affiliated with Netflix, Amazon, or Google/YouTube. It reads only the subtitle tracks the player already loads (or local `.srt`/`.vtt` files you drop in); it does not download video or touch DRM. Screenshots use a stand-in player and made-up dialogue.</sub>

---

## Platform setup & usage

### Netflix (`netflix.com`)
- Play any title on Netflix. English tracks are detected automatically from the player state and paired with Literal Japanese (直訳日本語), fast machine translation, or Netflix's official Japanese track (selectable in **⚙ Settings → Translation mode**).

### YouTube (`youtube.com`)
- Open any `/watch`, `/live`, or `/shorts` video with manual or auto-generated English captions (works across YouTube SPA navigation, default view, theater mode, and fullscreen).
- Native YouTube captions are hidden automatically when **Hide native player subtitles** is enabled, and dual subtitles stay aligned to the video frame.
- Hovering/clicking words, transcript seeking, saved words, and review quizzes work identically to Netflix.

### Amazon Prime Video (`amazon.co.jp`, `primevideo.com`, `amazon.com`)
- **Case A — Title has a native English subtitle track**:
  - Play the video; the extension intercepts Prime Video's TTML2/DFXP/WebVTT subtitle track automatically and shows **English + Literal Japanese** dual subtitles.
- **Case B — Prime Video Japan `(字幕版)` without an English track** (e.g. *The Intern* / 『マイ・インターン (字幕版)』 where Japanese subtitles are burned into the video stream):
  1. Start playing the movie. After a few seconds with no English track detected, the **External Subtitles (`📄`)** bar opens automatically in the right panel (you can also toggle it anytime via the `📄` button) with the title pre-filled (supporting both English titles like `The Intern` and Japanese titles like `マイ・インターン`).
  2. Click **⚡ Fetch English subtitles (1-click) / ⚡ 英語字幕をワンクリック取得**. The extension resolves the title to its IMDb ID, fetches the best English subtitle directly inside the panel (no external website visits or manual unzipping), displays **English + Literal Japanese** immediately, and saves it locally for that movie.
  3. If a release is slightly out of sync, click another release in the **candidate switcher** (top 8 English versions) or fine-tune with **`-0.5s` / `-0.1s` / `+0.1s` / `+0.5s`** (or <kbd>[</kbd> / <kbd>]</kbd>). You can also manually drop `.srt`, `.vtt`, `.zip`, or `.gz` files anytime.
  4. Click **⬛ Opaque backdrop (焼込み字幕カバー)** and drag **⚙ → Vertical position** (`0%–45%`) so the solid black dual-subtitle box either cleanly covers the burned-in theatrical Japanese subtitle or sits comfortably above it.

---

<details>
<summary><b>How it works</b> (architecture and design notes)</summary>

```
Netflix / YouTube / Amazon Prime Video page ───────────────────────────────────────
  inject.js  (MAIN world)     reads Netflix player state, observes YouTube timedtext
                              & Prime Video GetPlaybackResources / TTML2 / VTT,
                              seeks the active player
      │ window.postMessage
  content.js (isolated world) dual subtitles, external .srt/.vtt loader & offset,
                              opaque backdrop, transcript panel, popups, quiz
  lib.js                      pure functions: VTT/SRT/TTML2/DFXP/YouTube JSON3 & XML
                              parsers, literal batching & cache keys, tokenizing,
                              lemmas, phrase lookup (tested with node)
      │ chrome.runtime.sendMessage
background.js (service worker) CORS-free subtitle fetch, AI literal batches (Claude /
                              Gemini), Google Translate fallback, IndexedDB cache
                              (translations & external subs), daily backup
keystore.js                   API keys in the extension's own IndexedDB
options.html / options.js     settings page: keys, cache stats, usage log, backup
```

- **Literal Japanese (直訳日本語) with zero-waste caching.** When a Claude or Gemini key is
  configured, `literal` mode translates a lookahead window ahead of playback in batches of up
  to 20 cues (with 2 lines of preceding context) using structured JSON output. Every translated
  cue is cached in IndexedDB keyed by `videoId | lang | provider | hash(prevLine + line)`, so
  rewinds, replays, reloads, and re-dropped `.srt` files cost zero extra API calls. Without an
  API key (or on fallback), fast free machine translation runs automatically.
- **Multi-platform subtitle ingestion.** Netflix reads `parsedManifest.timedTextTrackList` from
  player state; YouTube reads `movie_player.getPlayerResponse()` and passively observes
  `/api/timedtext` (preserving POTokens/cookies); Amazon Prime Video passively observes
  `GetPlaybackResources` and `.ttml2`/`.dfxp`/`.vtt` responses, plus supports local external
  `.srt`/`.vtt`/`.ttml` files (UTF-8, UTF-16, Windows-1252) persisted per video in IndexedDB.
- **Idioms.** Every 2–6 word window around the cursor is tried, longest match wins; the first
  word is lemmatized and object pronouns dropped, so *figuring **it** out* finds *figure out*.
- **API keys never enter web pages.** Keys live in IndexedDB (`nds-keys`) that only the service
  worker and the settings page open. The content script sees only a non-secret `nds_ai` flag.
- **Backups.** Saved words, history and AI answers are written to
  `Downloads/NetflixDualSubs/backup.json` once a day (plus a monthly copy), and merged back
  on restore.
- **Pinned extension ID.** The `key` in `manifest.json` fixes the ID, so saved data stays with
  the extension even if its folder moves.

</details>

<details>
<summary><b>All features</b></summary>

- Pick your language in ⚙ (Japanese, Korean, Chinese, Spanish, Portuguese, French, German and
  11 more). Subtitles, word meanings and AI explanations follow it; the UI is Japanese for
  Japanese and English otherwise.
- Choose between **Literal (AI + auto fallback)**, **Fast machine translation**, or **Official
  subtitles** (where available).
- Hovering a word shows its meaning (built-in English–Japanese dictionary for Japanese, or
  translation for other languages); hovering the subtitle or the panel pauses the video.
- Save words (☆): underlined in the subtitles, listed with ▶ to jump back to the scene
  (across Netflix, YouTube, and Prime Video), exportable to Anki CSV.
- Review questions: meaning (4 choices), fill in the blank, your language → English, and listening
  (plays the scene with subtitles hidden).
- Sound effects, speaker names and lyrics (`[sighs]`, `SAM:`, `♪…♪`) are stripped automatically.

</details>

<details>
<summary><b>Development</b></summary>

```bash
node tests/test.js          # unit tests: parsers (VTT/SRT/TTML2/YouTube JSON3 & XML),
                            # site detection, literal batching/caching, lemmas, manifest MV3
node tests/e2e.mjs          # headless Chrome E2E test: dual subs, AI literal cache,
                            # external .srt drag-and-drop, timing offset, opaque backdrop
node tools/screenshots.mjs  # UI check: runs the real UI on a stand-in player page in
                            # headless Chrome and writes docs/screenshot-*.png
python3 tools/build_dict.py # rebuild ext/dict.json (pip install wn)
tools/install.sh            # copy ext/ to the internal disk (for a repo on an external drive)
```

Debug logs in DevTools are prefixed with `[NDS]`.

</details>

Dictionary data: EJDict (CC0) and Open Multilingual Wordnet; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Code: [MIT](LICENSE).
