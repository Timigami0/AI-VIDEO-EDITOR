# Stream Clipper v3 — Technical Audit & AI Lab Component Extraction Plan

**Audit Date:** 2026-12-05  
**Source Archive Inspected:** `references/source-archives/stream-clipper-v3.zip` (101,546 bytes)  
**Companion Reference Analysis:** [reference-video-analysis.md](./reference-video-analysis.md)  
**Execution Boundary Respected:** Static read-only inspection only. Archive was not executed, dependencies were not installed, no code was copied into `src/`, and the approved 11-system AI Lab architecture was not modified.

---

## Executive Summary of Most Valuable Discoveries

`stream-clipper-v3` is a **single-host, always-on Ubuntu livestream monitor and highlight-clipping bot** (1,543 lines in `recorder.py` + 4 helper scripts). It is **not** a general-purpose cloud-first video editor, and its core runtime model (continuous `streamlink` recording + `systemd` daemon + Telegram bot polling + local disk pruning) directly conflicts with our **WAKE–WORK–SLEEP scale-to-zero** architecture.

However, buried inside `recorder.py` are **8 high-value, lightweight, CPU-friendly media intelligence & composition algorithms** that cleanly fill gaps in our Phases 3–5 roadmap at **zero additional API cost**:
1. **Robust Audio Highlight Scoring (`seg_analysis` + `score_once` + `moment_score`):** Rolling median + MAD loudness z-score fused with **YAMNet ONNX** (`shout`, `laugh`, `crowd`, `react`), capping pure loudness so loud game music never outranks real vocal reactions.
2. **Sentence-Boundary Smart Clip Trimming (`smart_end`):** Extends a target cut point up to `+10s` until punctuation or a `>= 0.7s` speech pause rather than cutting mid-sentence.
3. **Production-Hardened Word-Level ASS Subtitle Builder (`write_ass` + `transcribe_words`):** Bypasses PyAV overhead by loading 16 kHz mono PCM directly into `faster-whisper`, avoids Whisper prompt-echo traps (`VERBATIM_PROMPT`), enforces monotonic timestamps, splits by pause/char-limit, masks profanity/slurs, applies `CAPTION_LEAD`, and renders fade-in + active-word color/scale pop.
4. **Adaptive Facecam + UI-Switch Composition (`detect_cam` + `detect_ui` + `layout_filter`):** Multi-corner Haar face voting across keyframes, inset facecam blur-out so the speaker isn't duplicated, and automated color-concentration/entropy/edge detection (`ui_like`) that dynamically switches `between(t,a,b)` from cropped gameplay to full-frame view when a map/menu appears.
5. **Multimodal Confirmation Guard (`scene_note`):** Never lets a fragile visual heuristic inject title text unless **both** visual coverage (`>= 25%`) and speech keywords agree.
6. **CV-Gated Logistic-Regression Taste Blending (`_fit` + `train_model` + `ml_weight`):** L2-regularized gradient descent in pure NumPy with leave-one-out / 5-fold cross-validation gating (`acc >= base + 0.05`) and progressive weight ramp (`0.0 -> 0.6`), preventing noisy early feedback from corrupting rankings.
7. **2-Pass Size-Capped Encoding (`encode`):** Automatically computes target bitrate (`MAX_MB`) and retries at `0.6x` bitrate if output exceeds the target delivery ceiling.
8. **Silent Dependency & Platform Caveats Caught:** `requirements.txt` omits `onnxruntime` (which `recorder.py` imports for YAMNet); `recorder.py` relies on Linux-only `/proc/meminfo` and `os.getloadavg()`; and the friend's original Python code has **no explicit license file** (IP clearance required before verbatim reuse).

---

## 1. Project Overview

- **Intended Purpose:** Monitor a list of Kick/Twitch/YouTube Live channels 24/7 on a rented Linux VPS (~$40/month, 2 CPUs, 4 GB RAM, 30 GB disk), record rolling 10-second MPEG-TS segments, detect loud/emotional audio moments, notify an operator in Telegram with screenshots, render `1080x1920` captioned vertical clips on button tap, and learn moment preferences from Good/Bad taps.
- **Architectural Paradigm:** Single-process multithreaded Python monolith (`recorder.py`) + optional Twitch IRC companion (`chatwatch.py`), managed by `systemd`, storing transient state in local `keep/index.json` and `decisions_v2.csv`.
- **Fundamental Difference from AI Lab:**
  - *Stream Clipper v3* = **always-on livestream recorder & highlight extractor** coupled to Telegram and local disk.
  - *AI Lab* = **cloud-first, event-driven, scale-to-zero (WAKE–WORK–SLEEP)** platform for **user-uploaded general-purpose video editing**, conversational instructions, style transfer, automatic QA, human approval gates, and Google Drive storage.

---

## 2. Source Directory Structure

Inspected safely from `references/source-archives/stream-clipper-v3.zip`:

```text
stream-clipper-v3/
├── READ-ME-FIRST.txt              (6,719 B)  User-facing overview, changelog, credits & limits
├── Stream-Clipper-Guide-v3.pdf    (21,487 B) 8-page illustrated setup & user manual
├── SETUP-COMMANDS.txt             (2,437 B)  Ubuntu 24.04 installation shell commands
├── requirements.txt               (55 B)     Python deps: faster-whisper, numpy, opencv-python-headless==4.10.0.84
├── recorder.py                    (64,820 B, 1,543 lines) Monolithic daemon, ML, CV, ASS, FFmpeg & Telegram bot
├── get_models.py                  (2,008 B)  Downloads YAMNet ONNX + AudioSet class CSV from HF/GitHub
├── connect_bot.py                 (830 B)    One-time Telegram getUpdates chat_id pairing into .env
├── bench_quality.py               (2,508 B)  Live-stream 720p vs 1080p encode speed/size benchmark
├── chatwatch.py                   (2,327 B)  Optional Twitch IRC chat-velocity spike detector -> trigger.txt
├── clipper.service.example        (378 B)    systemd unit file for 24/7 execution
├── streamers.example.txt          (65 B)     Example Kick/Twitch URL list
└── fonts/
    ├── Barlow-Bold.ttf            (108,220 B) Bundled display/caption font
    └── OFL-Barlow.txt             (4,377 B)   SIL Open Font License 1.1 text
```

---

## 3. Technology Stack

| Layer | Technology in Archive | Notes / Verified Details |
| :--- | :--- | :--- |
| **Language** | Python 3 (Ubuntu 24.04) | Standard library (`subprocess`, `threading`, `csv`, `json`, `wave`, `urllib.request`, `socket`) |
| **Media Ingestion** | `streamlink` (8.6 tested), `ffmpeg` / `ffprobe` (6.1 tested) | Invoked via `subprocess`; MPEG-TS 10s segment ring buffer |
| **Audio Event Classification** | `onnxruntime` + `audiomagic/yamnet-onnx` | **Bug noted:** `onnxruntime` is imported in `recorder.py:274` (`ya_load`) but **missing from `requirements.txt`** (relies on transitive install or manual install) |
| **Speech Recognition** | `faster-whisper` (1.2 tested, `base.en` int8 CPU) | Direct `wave` + `numpy` PCM loading bypasses PyAV; `vad_filter=True` |
| **Computer Vision** | `opencv-python-headless==4.10.0.84` + `numpy` | Explicitly pinned to `4.10` (`READ-ME-FIRST.txt` notes Haar cascade removal/issues in v5) |
| **Subtitles & Video Rendering** | Advanced SubStation Alpha (`.ass`) + FFmpeg `filter_complex` + `libx264` | Hardcoded `1080x1920`, `30 fps`, `-preset ultrafast -crf 26`, `Barlow-Bold.ttf` |
| **Preference Learning** | Custom NumPy L2 Logistic Regression | Gradient descent (`iters=600, lr=0.2, l2=2.0`) with z-score scaling and CV gate |
| **UI & Transport** | Telegram Bot API via `urllib` + `curl` | Polling `getUpdates`, inline keyboards (`mk:`, `sk:`, `gd:`, `bd:`, `nx:`) |
| **OS / Service** | Linux `systemd` + `/proc/meminfo` + `os.getloadavg()` | Explicitly untested and partially incompatible on Windows |

---

## 4. Component-by-Component Audit (All 15 Capabilities)

### Legend for Stage 3 Classifications
- **A — REUSE DIRECTLY:** Independent component usable with minimal change (*all code reuse remains gated on friend's written license/permission*).
- **B — REFACTOR AND ADAPT:** Useful logic requiring architectural refactoring to fit AI Lab interfaces, scale-to-zero workers, and general editing.
- **C — ARCHITECTURAL INSPIRATION:** Valuable algorithm/pattern best reimplemented cleanly inside AI Lab's TypeScript/Python worker architecture.
- **D — EXCLUDE:** Livestream-specific, always-on daemon, or redundant/fragile component excluded from AI Lab.

---

### 4.1 Audio Analysis & Highlight Detection
- **What it does:** Continuously analyzes 10s audio chunks to find exciting peaks while suppressing false positives from silence or constant loud background music.
- **Source files:** `recorder.py` (`seg_analysis` L838–867, `score_once` L895–914, `register_moment` L874–892).
- **Algorithm:** Computes RMS and peak dBFS, finds loudest 0.5s window (`off`), maintains a rolling 18-segment (~3 min) loudness history, computes median & MAD (`1.4826 * median(|x - median|)`), derives robust z-score `z`, and triggers if `z >= 2.5` or `(max(shout, laugh) >= 0.4 and z >= 1.0)`.
- **Dependencies:** `ffmpeg`, `numpy`, `statistics` (plus optional YAMNet).
- **Resource requirements:** Very low — single CPU core, <100 MB RAM, milliseconds per 10s chunk.
- **Cloud-worker suitability:** **High** — stateless per segment/chunk; ideal for CPU batch workers.
- **General-purpose adaptability:** **High** — directly solves "important-moment identification" and "audio analysis" in System 5 (`Video Understanding Pipeline`) for long uploads (podcasts, interviews, vlogs, gaming, demos).
- **Limitations:** Calibrated around short 10s chunks and sudden vocal excitement; misses quiet/intellectual highlights (where transcript/semantic scoring is needed).
- **Licensing & cost:** Friend's code (unlicensed — needs permission); `ffmpeg`/`numpy` free/OSS. **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (into a stateless Python worker analyzer emitting structured `AudioHighlightCandidate[]` JSON).

### 4.2 YAMNet-Based Audio Event Classification
- **What it does:** Classifies 521 AudioSet sound classes on CPU via ONNX and aggregates max probability across 4 reaction groups: `shout`, `laugh`, `crowd`, `react`.
- **Source files:** `get_models.py` (L1–53), `recorder.py` (`EV_GROUPS` L779–783, `ya_load` L815–835, `seg_analysis` L855–866).
- **Algorithm:** Downloads `audiomagic/yamnet-onnx` and `yamnet_class_map.csv` once, runs CPU `onnxruntime.InferenceSession` on 16 kHz mono `float32` waveform, takes `sc[:, cols].max()` per event group.
- **Dependencies:** `onnxruntime`, `numpy`, Hugging Face model download (~15 MB).
- **Resource requirements:** ~100–150 MB RAM, fast CPU inference (no GPU required).
- **Cloud-worker suitability:** **High** — small model, fast cold start on Kaggle/batch workers, zero GPU needed.
- **General-purpose adaptability:** **High** — useful signal for Video Understanding audio tagging (applause, laughter, cheering, speech vs. music) without calling paid/rate-limited Gemini APIs.
- **Limitations:** `onnxruntime` missing from `requirements.txt`; `.max()` across entire 10s window loses sub-second event localization; AudioSet labels skew toward acoustic events, not semantic topics.
- **Licensing & cost:** YAMNet (Apache 2.0), `onnxruntime` (MIT), `yamnet-onnx` HF weights (verify exact HF repo license header). **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (register `yamnet.onnx` in **Asset & Model Registry**; expose frame-level timestamps alongside window max in **Video Understanding**).

### 4.3 Loudness & Audio-Feature Analysis
- **What it does:** Extracts `mean_db`, `peak_db`, 0.5s peak offset, and rolling MAD-normalized loudness jump; filters silence (`mean < -55 dB`).
- **Source files:** `recorder.py` (`seg_analysis` L841–854, `score_once` L905–913).
- **Algorithm:** Pipes `ffmpeg -vn -ac 1 -ar 16000 -f f32le -` to stdout, computes RMS dBFS and peak dBFS in NumPy, reshapes into 8000-sample (0.5s) blocks to locate peak energy timestamp.
- **Dependencies:** `ffmpeg`, `numpy`.
- **Resource requirements:** Negligible CPU/RAM.
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **High** — also directly supports **Automatic Quality Assurance (System 6)** for detecting unwanted silence (`mean < -55 dB`) and audio clipping (`peak >= -0.3 dBFS`).
- **Limitations:** Does not compute EBU R128 / LUFS integrated loudness or true-peak (`ebur128` FFmpeg filter is better for broadcast QA).
- **Licensing & cost:** Free/OSS. **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (split into `AudioFeatureExtractor` for System 5 and `AudioQualityProbe` with LUFS/clipping for System 6).

### 4.4 `faster-whisper` Transcription
- **What it does:** Transcribes 16 kHz mono WAV audio using `faster-whisper` (`base.en`, `int8`, `cpu_threads=2`) with Silero VAD filtering.
- **Source files:** `recorder.py` (`get_model` L179–184, `load_wav` L187–193, `transcribe_words` L203–218).
- **Algorithm:** Extracts 16 kHz mono PCM WAV via FFmpeg, loads samples manually via Python `wave` + `numpy` (avoiding PyAV decoding overhead), runs `WhisperModel.transcribe(..., word_timestamps=True, vad_filter=True, language="en", condition_on_previous_text=False)`. Includes a defensive check against prompt-echo hallucinations (discarding output if every word is filler).
- **Dependencies:** `faster-whisper`, `numpy`, `ffmpeg` (~150 MB model download).
- **Resource requirements:** ~1 GB free RAM on CPU (`base.en` int8); dramatically faster on Kaggle T4 GPU (`float16`).
- **Cloud-worker suitability:** **High** — first-class fit for Kaggle GPU workers (`device="cuda", compute_type="float16"`) with CPU `int8` fallback.
- **General-purpose adaptability:** **High** — core of System 5 transcription; must generalize beyond hardcoded `language="en"` and `base.en` to configurable model/language selection in `Asset & Model Registry`.
- **Limitations:** Hardcoded English (`language="en"`), single global model instance, `base.en` accuracy drops on overlapping speech or accents.
- **Licensing & cost:** `faster-whisper` & Whisper weights (MIT). **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (wrap into a GPU/CPU-adaptive worker stage with content-hash transcript caching via System 10 `Processing Optimiser`).

### 4.5 Word-Level Timestamp Generation
- **What it does:** Produces `(start, end, word)` tuples and performs defensive timestamp cleanup (enforcing strict monotonicity and minimum duration) plus sentence-ending extension (`smart_end`).
- **Source files:** `recorder.py` (`transcribe_words` L209–214, `write_ass` L288–296, `smart_end` L519–532).
- **Algorithm:** Extracts `seg.words` from `faster-whisper`, enforces `st = max(st, last + 0.04)` and `en = max(en, st + 0.10)`, and in `smart_end` checks if speech is active at target cut time (`w[0] <= target < w[1] + 0.35`), extending up to `+extra` seconds until `.`/`?`/`!` or a `>= 0.7s` inter-word pause.
- **Dependencies:** `faster-whisper`.
- **Resource requirements:** Included in transcription cost.
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **High** — essential for **both** word-highlighted subtitles (matching `editing-reference1.mp4` & `editing-reference2.mp4`) and **natural cut-point alignment** in Editing Plans!
- **Limitations:** Heuristic pause threshold (`0.7s`) and English punctuation assumptions.
- **Licensing & cost:** MIT (`faster-whisper`) + friend's wrapper logic. **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (store standardized `TranscriptWord[]` JSON artifacts in **Asset Registry**; decouple from ASS so HyperFrames/Remotion and ASS can both consume it).

### 4.6 Animated ASS Subtitle Generation
- **What it does:** Converts word timestamps into styled `.ass` subtitles with line grouping, active-word color highlighting, scale-pop animation (`\t(\fscx,\fscy)`), line fade-in (`\fad`), timing lead (`CAPTION_LEAD`), filler stretching, and profanity/slur censoring.
- **Source files:** `recorder.py` (`ASS_HEAD` L229–240, `censor_word` L264–273, `show_text` L276–284, `write_ass` L287–352), `fonts/Barlow-Bold.ttf`, `fonts/OFL-Barlow.txt`.
- **Algorithm:** Groups words into lines (`<= 5` words, `<= 28` chars, split on pause `> 0.35s`), emits one `Dialogue` event per spoken word where the active word carries `\c&H<BGR>&` + optional two-stage scale pop (`88% -> 125% -> 112%`), clamps overlapping event intervals so only one caption appears on screen, and injects `CAPTION_LEAD` (`0.15s` early display).
- **Dependencies:** `libass` inside `ffmpeg` (`-vf ass=...`), `Barlow-Bold.ttf`.
- **Resource requirements:** Text generation <1 ms; FFmpeg burn-in adds minor CPU overhead.
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **High** — note that **our inspected `editing-reference1.mp4` and `editing-reference2.mp4` use this exact word-level active-color highlight pattern** (white base + yellow active word vs. Stream Clipper's teal). Also note `write_ass` assumes `PlayResX=1080, PlayResY=1920` and BGR hex (`&HBBGGRR&`).
- **Limitations:** Hardcoded `1080x1920` canvas, English-only swear list, ASS cannot render rich React/GSAP motion cards (where HyperFrames/Remotion shines), and hardcoded filler shouting (`um -> UMMM`) should be an optional style toggle, not always-on.
- **Licensing & cost:** Font is **SIL OFL 1.1** (reusable with notice); ASS generation logic needs friend's permission or clean-room TypeScript/Python implementation driven by our `StyleProfile` schema. **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (use `StyleProfile` in **Editing Style Intelligence** to generate either fast FFmpeg/ASS subtitles OR HyperFrames HTML/GSAP subtitle tracks).

### 4.7 FFmpeg Video Processing
- **What it does:** Performs MPEG-TS concatenation, blurred vertical background (`FILTER`), complex stack overlay graphs (`layout_filter`), bitrate-capped H.264/AAC encoding (`encode`), and fallback `0.6x` re-encoding if file size exceeds `MAX_MB`.
- **Source files:** `recorder.py` (`FILTER` L15–16, `layout_filter` L482–516, `build_clip` L543–614, `preview_clip` L1170–1185).
- **Algorithm:** Builds multi-branch `filter_complex` graphs (`split`, `crop`, `scale`, `boxblur`, `overlay`, `ass`), calculates `vb = max(800, int(MAX_MB * 8000 / dur) - 160)` to hit size targets, and runs `ffmpeg` inside `cwd="clips"` to avoid Windows path escaping quirks in `ass=` filters.
- **Dependencies:** `ffmpeg` / `ffprobe` (`libx264`, `aac`, `libass`).
- **Resource requirements:** CPU-intensive (`-preset ultrafast -crf 26` takes ~16–21s for a 26s clip on 2 vCPUs).
- **Cloud-worker suitability:** **High** — primary workload for Kaggle/cloud batch workers (and `preview_clip` pattern `640px` crf-30 is great for fast low-bandwidth previews!).
- **General-purpose adaptability:** **Medium-High** — `cwd` trick for ASS filter paths, bitrate-cap helper, and fast `640:-2` preview preset are broadly reusable; `1080x1920` hardcoded constants must be parameterized by `aspectRatio` and `resolution`.
- **Limitations:** Uses `-preset ultrafast` (low compression efficiency), no hardware encoder detection (`h264_nvenc` on T4 GPUs), synchronous blocking subprocess calls without checkpointing between stages.
- **Licensing & cost:** FFmpeg (`LGPL`/`GPL` when built with `libx264` — verify distribution implications if ever packaged). **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (extract clean FFmpeg command builders & preview presets into Phase 4 `VideoProcessingWorker`).

### 4.8 Facecam Detection & Adaptive Composition
- **What it does:** Detects whether a corner webcam/facecam exists across 10 keyframes, locates its coordinates, crops the face into a bottom stack panel (`cam_box`), blurs out the duplicate inset facecam from the main game panel (`inset_rect`), and falls back gracefully to blurred-background full-frame if no face is found.
- **Source files:** `recorder.py` (`CORNERS` L355, `pick_cam` L358–369, `detect_cam` L372–401, `cam_boxes` L404–411, `inset_rect` L424–429, `layout_filter` L482–516).
- **Algorithm:** Extracts 10 keyframe JPGs (`-skip_frame nokey`), scans 4 corner ROIs (`0.4W x 0.5H`) with OpenCV `haarcascade_frontalface_default.xml` (`equalizeHist`), clusters detections across frames (`|dx| < 0.035, |dy| < 0.05`), requires presence in `>= max(2, 0.4 * frames)` frames, averages coordinates, and derives proportional facecam + inset blur boxes.
- **Dependencies:** `ffmpeg`, `opencv-python-headless==4.10.0.84`.
- **Resource requirements:** ~4 seconds per clip on 2 CPUs (`READ-ME-FIRST.txt` measurement).
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **Medium** — great **when editing gaming/reaction/picture-in-picture videos**, and the **temporal consensus voting (`pick_cam`)** pattern generalizes cleanly to **speaker/subject framing & smart vertical reframing** (e.g., reframing 16:9 talking-head interviews into 9:16!). However, hardcoded `CAM_INSET = (0.29, 0.42)` and `GAME_CROP_W = 0.88` are stream-layout assumptions.
- **Limitations:** Haar frontal-face cascade misses side profiles, sunglasses, low-light faces, or anime VTuber avatars; pinned to OpenCV `4.10` (`READ-ME-FIRST.txt` warns v5 broke it); fails silently to plain layout if streamer turns away.
- **Licensing & cost:** OpenCV (Apache 2.0). **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (generalize into an optional `SubjectAndOverlayDetector` in System 5 & `SplitStackLayout` template in System 3, replacing brittle Haar cascades with modern OpenCV YuNet / MediaPipe Face Detection when appropriate).

### 4.9 Map & Menu Detection + Adaptive Layout Switching
- **What it does:** Detects time intervals `[start, end]` where a flat/low-detail UI screen (map, inventory, pause menu) fills the center of the frame and dynamically toggles FFmpeg's `overlay` filter (`enable='gt(between(t,...),0)'`) to show the uncropped full stream during those intervals, then switches back.
- **Source files:** `recorder.py` (`ui_like` L432–445, `detect_ui` L448–479, `layout_filter` L508–513).
- **Algorithm:** Extracts downscaled (`320px`) keyframes with `showinfo` timestamps, crops center `[0.25H:0.9H, 0.30W:0.65W]` to avoid HUD/chat/facecam, quantizes RGB into `8x8x8 = 512` bins (`top3 >= 0.88`), computes grayscale Shannon entropy (`< 3.5`), computes Canny edge density (`< 0.08`), smooths with a 3-frame majority filter, and merges contiguous intervals `>= 1.0s`.
- **Dependencies:** `ffmpeg`, `opencv-python-headless`, `numpy`.
- **Resource requirements:** Very fast (320px keyframes only).
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **Medium** — the **visual state-change detector -> FFmpeg `enable='between(t,a,b)'` layout-switch** architecture is a strong reusable pattern for tutorials/screen-recordings/presentations (e.g., auto-switching between speaker cam and slide/code view when a flat screen slide appears!). The exact thresholds (`0.88`, `3.5`, `0.08`) are tuned for dark game maps/menus and won't generalize out of the box to all content without calibration.
- **Limitations:** Keyframe-only (`-skip_frame nokey`) granularity depends on GOP length (e.g., 2s–4s keyframes); flat dark loading screens or fades can trigger false positives (which is why the author wisely added `scene_note`'s audio cross-check!).
- **Licensing & cost:** OpenCV (Apache 2.0), NumPy (BSD). **$0 cost.**
- **Classification:** **C — ARCHITECTURAL INSPIRATION** (adopt the `LayoutSwitchInterval[]` + center-ROI entropy/edge screen-type detector pattern in **Video Understanding** & **Composition Engine**, with configurable thresholds per domain).

### 4.10 Highlight Scoring & Moment Selection
- **What it does:** Combines loudness jump `z` and YAMNet audio events into a scalar score (`min(z, 6) + 8*max(shout, laugh) + 4*crowd + 3*react`), deduplicates moments within `HL_MIN_GAP` (90s), copies surrounding `.ts` slices (`6s` pre + `20s` post + `10s` extra buffer), and renders a peak thumbnail.
- **Source files:** `recorder.py` (`moment_score` L870–871, `register_moment` L874–892, `finalize_moments` L917–946, `top_moments` L949–959).
- **Algorithm:** Caps loudness contribution at `6` so non-vocal noise can't dominate vocal reactions; blends learned taste score when available (`(1 - wt)*score + wt*12*taste`); ranks non-overlapping candidates greedily.
- **Dependencies:** Pure Python + upstream audio features.
- **Resource requirements:** Trivial.
- **Cloud-worker suitability:** **High.**
- **General-purpose adaptability:** **Medium-High** — directly useful as a **candidate segment ranker** when a user uploads a long video (e.g., *"Cut the best 5 highlights from this 1-hour podcast/stream"*), though general editing also needs transcript-based semantic importance scoring (System 5 + AI Gateway).
- **Limitations:** Audio-only heuristic; ignores visual action, silence-removal edits, or user text instructions.
- **Licensing & cost:** Friend's code (requires permission). **$0 cost.**
- **Classification:** **B — REFACTOR AND ADAPT** (into a pluggable `MomentScoringStrategy` alongside semantic LLM scoring in System 5).

### 4.11 User Preference Learning (Feedback Collection)
- **What it does:** Presents short `640px` previews with `Good` / `Bad` buttons (`/review`) and records `Make clip` / `Skip` / `Good` / `Bad` taps into an append-only CSV (`decisions_v2.csv`) with 7 numeric features, keeping only the latest label per moment ID.
- **Source files:** `recorder.py` (`log_decision` L1027–1038, `read_labels` L1097–1114, `preview_clip` L1170–1185, `send_review` L1199–1218, `handle_callback` L1269–1299).
- **Algorithm:** Deduplicates user feedback by `id` (`latest[row["id"]]`), maps `mk`/`gd` -> `1` and `sk`/`bd` -> `0`, and serves balanced samples (half top-ranked, half random unexplored) for review.
- **Dependencies:** Standard library (`csv`), FFmpeg (for low-res preview), Telegram UI (to be replaced).
- **Resource requirements:** Minimal.
- **Cloud-worker suitability:** Control plane / UI layer (SQLite/API in AI Lab instead of CSV + Telegram).
- **General-purpose adaptability:** **High** — the **unbiased sampling strategy** (50% top-scored + 50% random) + **latest-decision deduplication** + **explicit human preview-review loop** maps directly to **Human Approval Workflow (System 7)** and **Reference Learning System (System 4)**.
- **Limitations:** Flat CSV lacks user/project/style-profile scoping and cannot capture *why* a user rejected a clip (bad cut vs. ugly captions vs. boring content).
- **Licensing & cost:** Friend's code (requires permission). **$0 cost.**
- **Classification:** **C — ARCHITECTURAL INSPIRATION** (implement structured feedback tables in AI Lab's SQLite registry rather than copying CSV + Telegram handlers).

### 4.12 Logistic-Regression Feedback Learning
- **What it does:** Trains a lightweight L2-regularized logistic regression classifier on 7 audio features (`loudness`, `shout`, `laugh`, `crowd`, `react`, `mean_db`, `peak_db`), validates via cross-validation, and activates taste-blending only if it beats majority-class guessing by `>= 5%`.
- **Source files:** `recorder.py` (`ML_FEATURES` L1066, `ml_vec` L1070–1072, `ml_weight` L1084–1088, `ml_predict` L1091–1094, `_fit` L1121–1129, `train_model` L1132–1167).
- **Algorithm:**
  - Requires `n >= 20`, `pos >= 5`, `neg >= 5`.
  - Standardizes features (`(X - mu) / (sd + 1e-6)`).
  - Runs Leave-One-Out CV when `n <= 100`, 5-fold CV when `n > 100`.
  - Fits L2-regularized binary cross-entropy via 600 GD steps (`lr=0.2, l2=2.0`).
  - Sets `ok = (cv_acc >= majority_baseline + 0.05)`.
  - Saves portable JSON weights (`models/moment_model.json`) and reports human-readable feature directions (`"loudness up, laugh down"`).
  - Ramps influence weight `min(0.6, max(0.0, (n - 20) / 150))`.
- **Dependencies:** `numpy` only (no scikit-learn, no PyTorch).
- **Resource requirements:** <50 ms on CPU, <1 MB RAM, JSON artifact <2 KB.
- **Cloud-worker suitability:** Runs instantaneously inside control plane or lightweight worker — zero GPU needed!
- **General-purpose adaptability:** **Very High** — **best single algorithmic gem in the archive.** See **Section 11 (Stage 5 Feedback Learning Design)** for full generalization across editing styles, cuts, zooms, and rejected effects.
- **Limitations:** Linear decision boundary only; small sample variance; currently operates only on 7 livestream audio features; `train_model` computes `mu/sd` before CV split (minor data-leakage bug in CV estimation that we should fix by computing `mu/sd` inside each fold!).
- **Licensing & cost:** Friend's code (requires permission) + NumPy (BSD). **$0 cost.**
- **Classification:** **C — ARCHITECTURAL INSPIRATION** (clean-room reimplementation in AI Lab's `Reference Learning System` with fold-isolated normalization and generalized style/edit feature vectors).

### 4.13 Video Quality Checks (`bench_quality.py` & Output Checks)
- **What it does:** Benchmarks 720p vs 1080p stream capture and clip encode time/size (`bench_quality.py`); inside `recorder.py`, checks output file size (`MAX_MB`), checks `video_size` via `ffprobe`, checks missing screenshot files, and drops corrupted/short audio (`len(a) < 16000`).
- **Source files:** `bench_quality.py` (L1–56), `recorder.py` (`video_size` L418–425, `build_clip` L607–608, `send_video` L714–716).
- **Algorithm:** Runs `ffprobe` for dimensions/duration; checks file byte size against `49 MB` Telegram limit.
- **Dependencies:** `ffprobe`, `streamlink` (in `bench_quality.py`).
- **Resource requirements:** Minimal.
- **Cloud-worker suitability:** `bench_quality.py` is tied to live `streamlink` URLs; `ffprobe` probing is suitable for cloud workers.
- **General-purpose adaptability:** **Low** as written — lacks real **Automatic Quality Assurance** checks (black frames via `blackdetect`, audio clipping, silence gaps, subtitle overlap/readability, resolution/FPS verification, export integrity).
- **Limitations:** `bench_quality.py` requires live streamers and mutates global `SEG`/`LAYOUTS`.
- **Licensing & cost:** Friend's code. **$0 cost.**
- **Classification:** **D — EXCLUDE** (`bench_quality.py`); keep only the standard `ffprobe` dimension/duration probe pattern for System 6.

### 4.14 Resource Monitoring
- **What it does:** Polls disk usage (`shutil.disk_usage`), Linux memory (`/proc/meminfo`), CPU load (`os.getloadavg()`), stream stall detection (`STALL_SEC=90`), and prunes `keep/` past `8 GB` (skipped first, then lowest score/oldest).
- **Source files:** `recorder.py` (`disk_pct` L1340–1342, `mem_pct` L1345–1354, `keep_gb` L1357–1365, `prune_keep` L1368–1388, `health_text` L1391–1408, `health_check` L1411–1426).
- **Dependencies:** Linux `/proc/meminfo`, `os.getloadavg()`, `shutil`.
- **Resource requirements:** Background daemon thread polling every 60s.
- **Cloud-worker suitability:** **Poor** — assumes an always-on Linux VPS with local persistent `keep/` storage, incompatible with stateless scale-to-zero workers and Windows control machines.
- **General-purpose adaptability:** **Low.**
- **Limitations:** Fails/returns `0.0` on Windows (`/proc/meminfo` missing, `os.getloadavg()` added only in recent Python/POSIX); `prune_keep` auto-deletes user candidate clips on disk pressure (violates our asset safety rule).
- **Licensing & cost:** Friend's code. **$0 cost.**
- **Classification:** **D — EXCLUDE** (AI Lab's `ResourceManager` + `QuotaMonitor` + ephemeral worker scratch cleanup + Google Drive storage supersede this cleanly).

### 4.15 Context-Aware Titles and Descriptions
- **What it does:** Picks a punchy quote from the transcript (`pick_quote`), cross-checks visual map/menu presence against speech keywords (`scene_note`), formats a title (`<= 100` chars), appends credit lines, campaign tags (`REQUIRED_TAGS`), mood/keyword hashtags, and paid-partnership disclosure reminders (`DISCLOSE`).
- **Source files:** `recorder.py` (`sentences` L617–625, `pick_quote` L628–648, `scene_note` L657–663, `make_title` L666–685, `make_tags` L688–700, `post_block` L703–710).
- **Algorithm:** Groups words into sentences; scores clean 3–10 word sentences (no profanity, not filler, `+2` for `!`/`?`, `+1` for hype slang, `+2` near audio peak); adds `"checks the map"` ONLY if `ui_fraction >= 0.25` AND speech matches `\b(map|zoom|waypoint)\b`; falls back to YAMNet mood templates.
- **Dependencies:** Pure Python + `re`.
- **Resource requirements:** Trivial (<1 ms).
- **Cloud-worker suitability:** **High** (runs anywhere).
- **General-purpose adaptability:** **Medium-High** — the **multimodal agreement guard** (`visual_confidence && speech_confirmation`) is a super smart anti-hallucination pattern for AI Lab! Hardcoded `GTA 6` / `#gta6` strings must be stripped and replaced by project metadata / optional AI Gateway copy generation.
- **Limitations:** Rule-based templates are rigid and GTA-6-specific; does not understand narrative arc.
- **Licensing & cost:** Friend's code. **$0 cost.**
- **Classification:** **C — ARCHITECTURAL INSPIRATION** (adopt the multimodal confirmation guard + disclosure/credit metadata rules; generate general titles/descriptions via `Universal AI Gateway` when requested).

### Bonus Audited Files
- **`chatwatch.py` (Twitch IRC spike monitor):** Connects anonymously to `irc.chat.twitch.tv:6667` (`NICK justinfan48213`) and writes `trigger.txt` on chat velocity spikes. **Classification: D — EXCLUDE** (livestream-only, Twitch-only).
- **`connect_bot.py` & Telegram bot loop (`recorder.py` L1438–1501) & `streamlink` recording (`start_rec`):** **Classification: D — EXCLUDE** (live capture daemon and Telegram bot transport do not fit our web/API control plane and uploaded-video workflow).

---

## 5. Algorithm Explanations (Key Reusable Mechanics)

1. **Robust MAD Loudness + YAMNet Fusion:**
   Using median and MAD (`1.4826 * median(|x - median|)`) instead of mean/std prevents a single huge explosion from inflating the baseline and blinding the detector to subsequent peaks. Capping `z` at `6` and weighting `8 * max(shout, laugh)` ensures human reactions beat raw sound effects.
2. **Temporal Consistency Facecam Voting (`pick_cam`) + Inset Blur (`inset_rect`):**
   Running Haar cascades across 10 keyframes and requiring a spatial cluster (`|dx|<0.035, |dy|<0.05`) in `>= 40%` of frames suppresses single-frame false positives (game NPCs/posters). Blurring the original inset corner (`boxblur=30:3`) before compositing the zoomed facecam below eliminates the awkward "double-face" artifact.
3. **3-Feature Flat-UI Detector (`ui_like`) + FFmpeg Time-Gated Overlay:**
   Quantized color concentration (`top3 >= 0.88`), low Shannon entropy (`< 3.5`), and low Canny edge ratio (`< 0.08`) inside the center crop cleanly separate flat menus/maps from rich 3D gameplay at near-zero compute cost, driving FFmpeg `enable='gt(between(t,a,b)+...,0)'`.
4. **Word-Level ASS Karaoke State Machine (`write_ass`):**
   Emits one `Dialogue` line per word with identical line text, moving the `\c` highlight and `\t` scale pop tag across word index `j == wi`, while clamping `events[k][1] <= events[k+1][0]` so two lines never collide.
5. **Cross-Validated Taste Blending (`train_model`):**
   Prevents premature overfitting on tiny user label sets (`n < 20` or <5 per class), validates out-of-sample against majority-class baseline (`+5%` margin), and linearly blends model score up to `60%` max weight as labels accumulate (`n = 20..170`).

---

## 6. Resource Requirements & WAKE–WORK–SLEEP Compatibility

| Workload | Stream Clipper Requirement | AI Lab Target Environment | Compatibility |
| :--- | :--- | :--- | :--- |
| **24/7 Stream Ingestion** | Continuous 26–59 MB/min disk write, always-on Ubuntu VPS (~$40/mo) | **Zero-cost WAKE–WORK–SLEEP** | **Incompatible** — excluded. |
| **YAMNet + MAD Loudness** | 1 CPU, ~150 MB RAM, milliseconds/chunk | Kaggle batch or lightweight CPU worker | **Excellent** — fits free CPU/GPU workers. |
| **`faster-whisper` (`base.en` int8)** | ~1 GB RAM on CPU; ~16s/clip | Kaggle T4 GPU (`float16`, <2s) or CPU worker | **Excellent** — fits Kaggle 30h/wk free quota cleanly. |
| **OpenCV Haar + UI check** | ~4s/clip on 2 CPUs, <300 MB RAM | Remote batch worker | **Excellent.** |
| **FFmpeg `1080x1920` encode** | 16–21s/clip on 2 CPUs | Remote batch worker (or HyperFrames + FFmpeg) | **Excellent.** |
| **Logistic-Regression Trainer** | <50 ms, <1 MB RAM | Control plane (Node/TS or lightweight worker) | **Excellent** — runs in milliseconds in TypeScript or Python! |

---

## 7. Licensing and Reuse Assessment (Stage 6)

| Asset / Component | Owner / Source | Verified License | Reuse / Redistribution Status |
| :--- | :--- | :--- | :--- |
| **Original Python scripts** (`recorder.py`, `bench_quality.py`, `chatwatch.py`, `connect_bot.py`, `get_models.py`, docs/PDF) | User's friend | **None specified in archive** (All rights reserved by default) | **Blocked from verbatim copy/redistribution** until friend explicitly grants a written license (e.g., MIT/Apache 2.0) or written reuse agreement. Concepts/algorithms can be studied; source code must not be copied without clearance. |
| **`Barlow-Bold.ttf`** + `fonts/OFL-Barlow.txt` | The Barlow Project Authors | **SIL Open Font License 1.1** | **Permitted** to bundle/redistribute with software provided copyright notice & `OFL-Barlow.txt` are retained; rendered video outputs are unrestricted. |
| **`faster-whisper` & Whisper weights** | SYSTRAN / OpenAI | **MIT License** | **Permitted** (permissive; keep copyright notice). |
| **`numpy`** | NumPy Developers | **BSD-3-Clause** | **Permitted**. |
| **`opencv-python-headless`** | OpenCV | **Apache 2.0** | **Permitted**. |
| **`onnxruntime`** | Microsoft | **MIT License** | **Permitted** *(note: missing from `requirements.txt` in archive)*. |
| **YAMNet model (`yamnet-onnx` / AudioSet)** | Google / `audiomagic` HF repo | **Apache 2.0** (Google YAMNet; verify `audiomagic/yamnet-onnx` HF card) | **Permitted** for Apache 2.0 weights; verify exact HF repo card before Phase 4 download. |
| **`ffmpeg` (with `libx264`)** | FFmpeg / VideoLAN | **LGPL v2.1+ or GPL v2+/v3+** (with `libx264`) | **Permitted** to invoke via CLI on workers; if redistributing binary bundles with `libx264`, GPL obligations apply. |
| **Twitch / Kick / YouTube live capture (`streamlink`)** | Third-party platforms | Platform ToS & Creator Copyright | **Out of scope / Excluded** — AI Lab edits user-supplied/permitted assets only. |

**Unresolved License Questions to Confirm with Your Friend:**
1. Will your friend grant a formal open-source license (e.g., MIT or Apache 2.0) or explicit written permission allowing reuse/modification inside AI Lab?
2. Are any external assets or ideas in `recorder.py` derived from third-party snippets with separate license notices?

---

## 8. Recommended Reusable Components (Categories A, B, C)

| Component | Category | Target System in AI Lab | Notes |
| :--- | :--- | :--- | :--- |
| `Barlow-Bold.ttf` + `OFL-Barlow.txt` | **A — Reuse Directly** | Asset & Model Registry / Style Intelligence | SIL OFL 1.1 permits direct bundling with notice. |
| Audio Highlight & MAD Loudness Analyzer | **B — Refactor & Adapt** | Video Understanding Pipeline (System 5) | Clean stateless chunk analyzer; requires friend permission if adapting code, or clean-room TypeScript/Python implementation. |
| YAMNet Audio Event Tagger | **B — Refactor & Adapt** | Video Understanding (System 5) + Registry (System 9) | Register `yamnet.onnx` in Asset & Model Registry; fix missing `onnxruntime` dependency. |
| `faster-whisper` Direct-PCM Transcriber + Word Cleanup | **B — Refactor & Adapt** | Video Understanding (System 5) + Optimiser (System 10) | Generalize language & model selection; cache transcripts by content hash. |
| `smart_end` Sentence-Completion Cut Aligner | **B — Refactor & Adapt** | Video Understanding / Editing Plan Generator | Prevent abrupt mid-sentence cuts in any editing workflow. |
| Word-Level Animated ASS Subtitle Renderer | **B — Refactor & Adapt** | Style Intelligence (System 3) + Composition Engine | Parameterize colors (supports both teal and yellow from `editing-reference1/2.mp4`), canvas size, and optional filler styling. |
| Facecam / Subject-Framing Detector & Inset Blur | **B — Refactor & Adapt** | Video Understanding (System 5) + Composition Engine | Generalize from corner-only Haar cascade to configurable portrait reframing & PiP detection. |
| FFmpeg Size-Cap & Fast Preview Preset | **B — Refactor & Adapt** | Cloud Workers (System 8) + Approval Previews (System 7) | Reuse `640px` fast preview & bitrate ceiling math. |
| Adaptive UI/Screen-Switch Detector (`between(t,a,b)`) | **C — Architectural Inspiration** | Video Understanding (System 5) + Composition Engine | Great pattern for screen-share / tutorial / presentation videos. |
| Multimodal Agreement Guard (`scene_note`) | **C — Architectural Inspiration** | Video Understanding / AI Gateway | Require visual + speech agreement before auto-generating descriptive callouts. |
| CV-Gated Logistic-Regression Taste Model | **C — Architectural Inspiration** | Reference Learning System (System 4) & Style Intelligence (System 3) | Reimplement cleanly in AI Lab with fold-isolated normalization & generalized style/edit features (see Section 11). |

---

## 9. Components to Exclude (Category D)

| Component | Reason for Exclusion |
| :--- | :--- |
| **`streamlink` 24/7 Live Recorder (`start_rec`, `is_live`, `main`)** | Built for always-on livestream scraping; conflicts with upload-based general editor, WAKE–WORK–SLEEP scale-to-zero, and platform ToS boundaries. |
| **Telegram Bot Daemon (`listener`, `api`, `connect_bot.py`)** | Couples workflow to Telegram polling and `49 MB` upload limits; AI Lab uses a clean web/API control plane + Google Drive. |
| **`systemd` Service (`clipper.service.example`)** | Linux always-on daemon config; incompatible with scale-to-zero. |
| **`chatwatch.py` (Twitch IRC)** | Twitch-livestream-specific chat spike detector. |
| **Linux Resource Watchdog & Auto-Pruner (`/proc/meminfo`, `prune_keep`)** | OS-specific (`Linux` only), assumes persistent VPS disk, and deletes user assets automatically (violates our asset protection policy). |
| **`bench_quality.py`** | Coupled to live `streamlink` streams. |
| **Hardcoded `GTA 6` Tags & `DISCLOSE` Strings** | Campaign-specific boilerplate; replace with configurable project metadata. |

---

## 10. AI Lab Integration Mapping (Preserving Approved 11 Systems)

No changes to the approved 11-system architecture are required; every extracted capability fits cleanly inside existing module boundaries:

1. **System 1 — Resource Manager:** Uses worker job/stage execution and `QuotaMonitor` instead of `recorder.py`'s `/proc/meminfo` loop; adds `onnxruntime` / `faster-whisper` / `opencv` to `WorkerJobContract.requiredSoftware` declarations.
2. **System 2 — Universal AI Gateway:** Replaces rule-based `GTA 6` titles/hashtags with optional prompt-versioned title/summary/editing-plan generation, enhanced with the **multimodal agreement guard** inspired by `scene_note`.
3. **System 3 — Editing Style Intelligence:** Absorbs configurable subtitle parameters from **both** `stream-clipper-v3` (`Barlow Bold`, fade-in, active-word highlight color, pop scale, pause break, profanity masking, caption lead) **and** `editing-reference1/2.mp4` (`#FFFFFF` + `#F5D033` yellow word highlight, lower-center safe band, 2–4 word segments), plus layout presets (`single_frame_full`, `split_stack`, `blur_pillarbox`).
4. **System 4 — Reference Learning System:** Hosts the generalized **CV-gated Preference Learning Engine** (see Section 11 below) and reference video feature extraction (`subtitle region/colors`, `cut pacing`, `shot-scale jumps`, `UI interval detection`).
5. **System 5 — Video Understanding Pipeline:** Integrates the modular specialist stages: `ffprobe` metadata -> FFmpeg 16 kHz audio extract -> MAD loudness + YAMNet event tagging -> `faster-whisper` word-level transcription -> face/subject & flat-UI interval detection -> `smart_end` sentence boundary catalog.
6. **System 6 — Automatic Quality Assurance:** Borrows `mean_db < -55` silence & peak clipping audio checks (upgraded to `ebur128` + clipping detection) alongside black-frame, subtitle timing overlap, and export size/integrity verification.
7. **System 7 — Human Approval Workflow:** Adopts `640px` low-bandwidth preview generation (`preview_clip` pattern) and balanced preview review queues (`/review` sampling 50% top + 50% exploratory) before final export approval.
8. **System 8 — Portable Cloud Workers:** Packages the Python media specialists (`faster-whisper`, `yamnet.onnx`, `opencv`, `ffmpeg`) into stateless Phase 4 batch worker scripts executed on Kaggle/remote workers under `WorkerJobContract`.
9. **System 9 — Asset and Model Registry:** Registers `yamnet.onnx`, `yamnet_class_map.csv`, `faster-whisper` model specs, `Barlow-Bold.ttf` (+ `OFL-Barlow.txt`), word-level transcript JSON, and trained lightweight `PreferenceModel` JSON weights.
10. **System 10 — Processing Optimiser:** Caches extracted audio, YAMNet features, word-level transcripts, and face/UI detections by `(inputAssetHash, stageParamsHash)` so conversational style revisions ("make subtitles yellow and larger", "remove zoom") re-render **only** the composition/FFmpeg stage without re-running Whisper or YAMNet!
11. **System 11 — Shared Documentation System:** Stores this audit ([stream-clipper-integration-audit.md](./stream-clipper-integration-audit.md)) and the reference video analysis ([reference-video-analysis.md](./reference-video-analysis.md)).

---

## 11. Stage 5 — Feedback Learning Design (Generalized Preference Subsystem)

### Assessment of Stream Clipper's Existing Taste Model
Stream Clipper's logistic regression (`_fit` + `train_model`) has **three genuinely smart engineering properties**:
1. **Cold-start protection:** Disabled until `n >= 20`, `pos >= 5`, `neg >= 5`.
2. **Self-validation gate:** Cross-validates against majority-class baseline (`acc >= base + 0.05`) before allowing the model to influence anything.
3. **Progressive trust ramp + explainability:** Caps influence weight (`<= 0.6`) and prints top signed weights so users see *what* it learned.

However, as built, it only predicts whether a 10s livestream chunk is "clip-worthy" from 7 audio numbers (`loudness`, `shout`, `laugh`, `crowd`, `react`, `mean_db`, `peak_db`), and it leaks normalization statistics (`mu`, `sd`) across CV folds.

### Generalizing into AI Lab's `Reference Learning System` (Lightweight, Zero-Training-Cost)
We can build a pure-TypeScript (or NumPy) **Structured Preference Learning Subsystem** inside System 4 (`Reference Learning`) + System 3 (`Editing Style Intelligence`) without any neural network fine-tuning or GPU training:

| Preference Target | Observable Signals Logged from User Decisions | Lightweight Learning Mechanism (No Model Retraining) |
| :--- | :--- | :--- |
| **1. Preferred Moments** | `Approve` / `Reject` / `Include` / `Exclude` on candidate segments | **CV-gated L2 Logistic Regression** over `[loudness_z, shout, laugh, crowd, react, speech_rate, sentiment_exclaim, duration_sec, face_present, ui_fraction]` (with strict per-fold standardization!). |
| **2. Preferred Subtitle Styles** | Choice of style profile + conversational tweaks (`"bigger"`, `"yellow"`, `"fewer words"`, `"no fade"`) + Good/Bad on previews | **Structured Style Delta Log + Thompson/EMA parameter priors**: tracks accepted vs. overridden values for `fontSize`, `activeWordColor`, `maxWordsPerSegment`, `positionVerticalPct`, `popScale`, `fadeInSeconds`. |
| **3. Preferred Cutting Patterns** | User keeping vs. trimming/reworking cuts; feedback on clip length & pause sensitivity | Tracks accepted `cutsPerMinute`, `pauseBreakThreshold`, and whether `smart_end` sentence-extension was kept vs. manually trimmed. |
| **4. Preferred Zoom Levels** | User feedback (`"less aggressive zoom"`, `"remove punch-in"`) and preview approvals | Tracks approval rates bucketed by `zoomIntensity` (`none`, `subtle_1.08x`, `moderate_1.15x`, `punch_1.25x`). |
| **5. Preferred Compositions** | Selected/approved layout (`single_frame_full`, `split_stack`, `blur_pillarbox`, `ui_auto_switch`) | Per-content-type contextual preference counts (e.g., `gaming_with_facecam -> split_stack`, `talking_head -> single_frame_full`). |
| **6. Consistently Rejected Effects** | Repeated `Bad` / revision tags (`"remove filler stretch"`, `"no pop animation"`, `"no blur bg"`) | **Negative-constraint rules / penalty weights**: if an effect has `>= 3` rejections and `< 20%` approval rate for a user/project, mark it `discouraged` in default plan generation and warn during plan review. |

**Strict Honesty Rule:**
- The system **only** updates preference weights or priors for features and decisions that the user **actually interacted with and observed**.
- It stores human-readable JSON preference weights & audit summaries (never claiming deep LLM/Whisper/vision weight retraining).

---

## 12. Risks, Limitations, and Architectural Improvements

1. **IP / Missing License Risk:** `stream-clipper-v3.zip` contains no license file for your friend's Python code. **Mitigation:** Obtain explicit written permission/license before copying any code; reimplement algorithms cleanly against AI Lab TypeScript/Python interfaces.
2. **CV Data Leakage in `train_model()`:** Stream Clipper standardizes `Xs = (X - mu) / sd` *before* splitting folds. **Improvement:** Compute `mu` and `sd` strictly inside each training fold during cross-validation.
3. **Hardcoded `1080x1920` & English-Only Assumptions:** `write_ass`, `layout_filter`, `WHISPER_MODEL="base.en"`, and `censor_word` hardcode vertical 9:16 English gaming. **Improvement:** Parameterize aspect ratios (`9:16`, `16:9`, `1:1`, `4:5`), target resolutions, Whisper language (`auto` or explicit), and optional profanity dictionaries inside `StyleProfile`.
4. **Brittle Haar Face Detection:** OpenCV `4.10` Haar cascades fail on side profiles, occlusions, or non-human avatars, and v5 removed/changed legacy cascades. **Improvement:** Support OpenCV YuNet (`face_detection_yunet`) or MediaPipe behind a `FaceDetectorPort`, keeping temporal consistency voting (`pick_cam`).
5. **Missing `onnxruntime` in `requirements.txt`:** Attempting clean installs from `requirements.txt` alone fails YAMNet loading unless `onnxruntime` is explicitly declared in our worker requirements.
6. **Composition Duplication Guard:** Use **HyperFrames + FFmpeg** (or FFmpeg ASS for fast subtitle-only presets) behind a single `CompositionEngine` port — do not maintain parallel duplicated renderers unless justified after inspecting a workflow tutorial.

---

## 13. Estimated Integration Complexity

| Work Package | Complexity | Effort Driver |
| :--- | :--- | :--- |
| **Style Schema + ASS/Subtitle Configurability** | **Low** | Pure data modeling + clean TypeScript/Python generator |
| **CV-Gated Logistic-Regression Taste Engine (System 4)** | **Low–Medium** | ~150 lines clean TypeScript/Python + thorough unit tests |
| **Audio Intelligence Worker (MAD + YAMNet + Quality Probes)** | **Medium** | Python batch worker script + `WorkerJobContract` wiring + model registry |
| **`faster-whisper` Word-Timestamp Worker + Stage Cache** | **Medium** | Kaggle/batch worker integration + content-hash caching |
| **Face/Subject Framing + UI Screen-Switch Composition** | **Medium–High** | Generalizing layouts beyond `1080x1920` gaming & calibrating thresholds |

---

## 14. Recommended Implementation Order (Pending User Approval)

1. **Step 1 (IP Clearance + Phase 3 Core):** Confirm permission/license with your friend. Meanwhile, implement AI Lab's own **Editing Style Intelligence** (`StyleProfile` seeded with the observed `editing-reference1/2.mp4` yellow-highlight vertical profile + optional split-stack preset) and **CV-Gated Preference Learning Engine** in **Reference Learning System**.
2. **Step 2 (Phase 3 Video Understanding Contracts & Plan Generation):** Define `VideoAnalysisReport` (metadata, audio features, YAMNet events, word-level transcript, `smart_end` cut candidates, UI/subject intervals) and build structured editing-plan generation via `Universal AI Gateway` + multimodal agreement rules.
3. **Step 3 (Phase 4 Python Batch Worker Bundle):** Build clean, stateless Python worker modules (`audio_analyze`, `transcribe_words`, `detect_framing_and_ui`, `render_ffmpeg_ass` / `HyperFrames`) with explicit `requirements-worker.txt` (including `onnxruntime`), CPU/GPU selection, and `Processing Optimiser` stage caching.
4. **Step 4 (Phase 5 QA & Human Approval):** Wire `ffprobe` + silence/clipping/blackframe/subtitle QA checks, `640px` fast preview generation, and the balanced review/approval feedback loop into System 6 & System 7.

---

**Status:** Audit complete. **Permission Update (2026-12-05):** User confirmed explicit reuse permission from the author of `stream-clipper-v3` for Phase 3+ clean-room/adapted integration, subject to honoring third-party licenses (`OFL-Barlow.txt` SIL OFL 1.1, `faster-whisper` MIT, `onnxruntime` MIT, `opencv-python-headless` Apache 2.0), fixing missing `onnxruntime` declarations in Phase 4 worker specs, avoiding Linux-only `/proc/meminfo` / `os.getloadavg()` assumptions, and keeping excluded livestream/Telegram/`systemd`/24-7 components out.
