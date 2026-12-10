# Reference Video Analysis Report

**Audit Date:** 2026-12-05  
**Target Directory:** `references/reference-videos/`  
**Scope Status:** Read-only visual and textual inspection (no files modified; no code integrated).

---

## 1. Inspection Scope & Honest File Verification

- The filename `references/reference-videos/editing-reference.mp4` **does not exist** in the workspace.
- Two reference video files **were** found in `references/reference-videos/` and inspected directly:
  1. `references/reference-videos/editing-reference1.mp4` (11,483,840 bytes, ~11 seconds observed)
  2. `references/reference-videos/editing-reference2.mp4` (9,236,730 bytes, ~11 seconds observed)
- **Important Observation:** Neither `editing-reference1.mp4` nor `editing-reference2.mp4` is a software tutorial walkthrough demonstrating Remotion, HyperFrames, Whisper, FFmpeg, yt-dlp, or a conversational AI-editor UI. Instead, both are **short-form edited output examples** (vertical social-video clips) demonstrating a specific caption, framing, and pacing style.

---

## 2. Observed Characteristics Across the 10 Requested Dimensions

### 2.1 Editing Workflow & Sequence of Operations
- **Not directly shown** in either video (these are finished short-form clips rather than a screen-recorded workflow tutorial).
- Observable output pipeline characteristics present in the clips:
  1. Vertical portrait framing (`9:16` aspect ratio).
  2. Speech-to-text segmentation into short 2–4 word caption phrases.
  3. Word-by-word active-word color highlighting synchronized to speech.
  4. In `editing-reference2.mp4`, a late-clip hard jump cut to a tighter close-up shot (`~00:09–00:10`).

### 2.2 Subtitle Typography, Colours, Positioning, and Animation
- **Font style:** Clean, bold, sans-serif, sentence-case typography with subtle rounded strokes.
- **Colors:**
  - Base (unhighlighted/spoken context) words: **White** (`#FFFFFF` approx.) with a crisp **dark/black outline and soft drop shadow** for contrast over light backgrounds (visible over white hoodie and beige car interior).
  - Active (currently spoken) word: **Bright Yellow** (approx. `#F5D033`–`#FFE033`), clearly visible in frames `00:00` (`love`), `00:01` (`heaved`), `00:03` (`to`), `00:05` (`compliment`), `00:07` (`yet`), `00:10` (`prize`) of `editing-reference1.mp4`, and `00:00` (`One`), `00:01` (`magic`), `00:05` (`wait`), `00:07` (`something`), `00:11` (`the`) of `editing-reference2.mp4`.
- **Positioning:** Centered horizontally, placed in the **lower-center / upper-lower-third band** (roughly ~68%–75% down the vertical frame — high enough to clear platform UI overlays at the very bottom while keeping the speaker's face unobstructed in the upper half).
- **Words per segment:** Typically **2 to 4 words** (1 to 2 short lines max, e.g., `"I love when"`, `"me that heaved"`, `"favorite magic tricks"`, `"that I really have no hips"`).
- **Animation:** Word-level karaoke highlight switching color word-by-word as spoken; no heavy bounce, rotation, or neon glow box observed.
- **Formatting artifacts observed:** Missing sentence-boundary punctuation in places (`"compliment Please"` in `editing-reference1.mp4`), minor ASR transcription error (`"me that heaved"` in `editing-reference1.mp4`), and occasional capitalization of sentence starters (`"One"`, `"Better"`, `"You"`).

### 2.3 Cutting Frequency and Pacing
- **`editing-reference1.mp4`:** Single continuous ~11-second take with **0 hard video cuts**; pacing is driven by conversational speech cadence, expressive facial shifts, and hand gestures.
- **`editing-reference2.mp4`:** Mostly continuous ~9.5-second medium-wide segment followed by a **single abrupt jump cut / shot change** around `00:10` to a close-up face shot for the punchline (`"You get what I'm saying. You get the..."`).

### 2.4 Zoom and Camera Movement Patterns
- **`editing-reference1.mp4`:** Close-up handheld selfie camera in a car seat; natural subtle handheld micro-motion and head/angle shifts (left tilt, smile, lean-in) rather than synthetic post-production digital zoom keyframes.
- **`editing-reference2.mp4`:** Stationary medium-wide shot (`00:00–00:09`) where the speaker steps back and turns sideways to demonstrate silhouette/fit, followed by a handheld close-up (`00:10–00:11`) as she reaches toward the camera. No continuous smooth Ken Burns / algorithmic zoom-ramp observed.

### 2.5 Transitions and Visual Effects
- No wipes, dissolves, glitch transitions, overlays, stickers, b-roll cutaways, or split-screen layouts are present in either clip.
- Clean straight cut in `editing-reference2.mp4` at `00:10`.

### 2.6 Composition and Framing
- **Aspect ratio:** Vertical `9:16` portrait.
- **`editing-reference1.mp4`:** Tight head-and-shoulders close-up; face occupies the upper ~55% of the frame, leaving the lower-middle band clear for captions.
- **`editing-reference2.mp4`:** Three-quarter body / medium-wide indoor shot (`00:00–00:09`) shifting to close-up head framing (`00:10–00:11`); speaker stays horizontally centered with clean headroom.

### 2.7 Audio Treatment
- Natural direct-to-camera speech with clear vocal presence.
- No background music track, sound effects (whooshes/pops), or heavy comedic audio distortion observed in the inspected media.

### 2.8 Editing Decisions That Appear Automated
- **Auto-captioning with word-level alignment:** Evident from active-word yellow highlighting synchronized to speech and a characteristic ASR misrecognition (`"me that heaved"` at `00:01` in `editing-reference1.mp4` and missing period before `"Please"` at `00:05`).
- **Automated line wrapping:** Keeps subtitles compact (2–4 words, max 2 lines) in a consistent safe zone.

### 2.9 Conversational Interaction & User Approval Patterns
- **Not demonstrated** in either video file (neither clip shows an editing tool UI, prompt, or approval step).

### 2.10 Tools and Technologies Demonstrated
- **Not directly shown on screen.** Word-level yellow-highlighted sans-serif captions are consistent with standard short-form auto-captioners (or ASS/HTML-CSS/Remotion/HyperFrames subtitle templates), while the exact authoring tool cannot be verified from the rendered MP4 frames alone.

---

## 3. Structured Editing-Style Profile (Candidate Preset)

Below is a structured style profile capturing **only** what was directly observed in `editing-reference1.mp4` and `editing-reference2.mp4` (for use in **Editing Style Intelligence**, System 3):

```json
{
  "schemaVersion": "1.0.0",
  "styleId": "talking-head-vertical-yellow-word-highlight-v1",
  "sourceReferences": [
    "references/reference-videos/editing-reference1.mp4",
    "references/reference-videos/editing-reference2.mp4"
  ],
  "composition": {
    "aspectRatio": "9:16",
    "layoutMode": "single_frame_full",
    "framingStyle": "centered_speaker_with_lower_safe_zone"
  },
  "subtitles": {
    "enabled": true,
    "fontFamily": "Sans-Serif Bold (configurable, e.g. Barlow Bold / Inter Bold)",
    "baseColor": "#FFFFFF",
    "activeWordColor": "#F5D033",
    "outlineColor": "#000000",
    "outlineWidthPx": 4,
    "shadowOpacity": 0.4,
    "positionVerticalPct": 72,
    "alignment": "bottom_center_safe",
    "maxWordsPerSegment": 4,
    "maxLines": 2,
    "wordHighlightMode": "active_word_color_switch",
    "lineFadeInSeconds": 0.0
  },
  "pacingAndCuts": {
    "cuttingFrequency": "low_to_moderate",
    "punchInOnClosingHook": true,
    "allowNaturalLongTakes": true
  },
  "zoomAndMotion": {
    "syntheticZoomIntensity": "none_observed",
    "cameraFramingShifts": "manual_or_cut_based_closeup"
  },
  "transitionsAndEffects": {
    "transitionStyle": "hard_cut",
    "bRollOverlays": false,
    "stickersOrGraphics": false
  },
  "audioTreatment": {
    "preserveOriginalSpeech": true,
    "backgroundMusic": "none",
    "soundEffects": "none"
  }
}
```

---

## 4. Mapping to AI Lab Capabilities & Configurable Parameters

| Observed Behaviour | Configurable Parameter in `Editing Style Intelligence` | Reusable Capability in `Video Understanding` / `Reference Learning` |
| :--- | :--- | :--- |
| Lower-third white bold text + yellow active word | `subtitles.baseColor`, `subtitles.activeWordColor`, `subtitles.outlineColor`, `subtitles.positionVerticalPct` | **Reference Learning:** Sample subtitle bounding-box region & dominant text/highlight colors across frames; **Video Understanding:** Word-level timestamp alignment. |
| 2–4 word compact phrase chunking | `subtitles.maxWordsPerSegment`, `subtitles.maxLines`, `subtitles.maxCharsPerLine` | **Editing Plan / Subtitle Engine:** Pause- and length-aware word grouping with punctuation cleanup hook before final render. |
| Late punch-in to close-up (`editing-reference2.mp4`) | `pacingAndCuts.punchInOnClosingHook`, `zoomAndMotion.closeupCutScale` | **Reference Learning:** Detect shot-scale jumps (medium-wide -> close-up face area ratio change) at scene boundaries via FFmpeg/face-size heuristics. |
| Clean direct-to-camera audio, zero music/SFX | `audioTreatment.preserveOriginalSpeech`, `audioTreatment.backgroundMusicGain` | **Video Understanding:** Speech vs. music separation / loudness profiling to avoid forcing unwanted BGM onto conversational talking-head styles. |
| ASR word errors (`"heaved"`) & missing punctuation | `subtitles.requireHumanTranscriptReview` | **Automatic QA & Human Approval Workflow:** Flag low-confidence ASR tokens & missing sentence punctuation during plan/preview review before final burn-in. |

---

## 5. Gaps & Limitations

1. **Missing Tutorial Walkthrough:** Neither clip demonstrates how to build or prompt the editing pipeline (Remotion vs. HyperFrames, `yt-dlp`, or conversational revision turns). If a longer tutorial video exists outside `references/reference-videos/`, supplying its path or URL will let us extract workflow-level details in Phase 3/4.
2. **No Multi-Layer / B-Roll Reference Yet:** Because both clips are single-speaker talking-head shorts, complex motion-graphics/B-roll/split-screen reference profiles are not represented here (though `stream-clipper-v3` provides a complementary reference for **stacked game + facecam** split layouts).
