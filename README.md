# AI Lab — Local & Cloud-Ready AI Video Editing System (v1.1)

A modular AI video editing CLI and orchestration pipeline featuring local FFmpeg rendering, automated media QA, and human-in-the-loop approval gates.

## Demo (30 seconds)

![Terminal session: an unknown instruction is refused; a trim, fade and volume edit is rendered, reviewed and signed off; then the source and export play side by side](./docs/media/demo.gif)

A replay of a real CLI session on a generated test clip, drawn as a terminal (not a desktop screen capture). JSON log lines and a Node warning are hidden, and the clip's folder is shortened to `./`. The GIF has no sound.

## Current Status & Capabilities (v1.1)
- **Phase 0 & 1:** Environment, Architecture & ADRs (Complete — see [docs/architecture/technical-blueprint.md](./docs/architecture/technical-blueprint.md))
- **Phase 2:** Core 11-System Foundation & Approval State Machine (Implemented & Tested)
- **v1.1 Local Video Editing Pipeline (Live & Working):**
  - **Multi-Rule FFmpeg Instruction Parser (`src/systems/cloud-workers/ffmpeg-instruction-parser.ts`):** Translates conversational `edit` commands into chained `-vf` and `-af` filter graphs supporting trim/cut, scale/resize, speed adjustment (`setpts`/`atempo`), fade-in/out, and volume control.
  - **Local FFmpeg Worker:** Executes real local renders and exports `.mp4` files to `outputs/`.
  - **System 9 Automated QA (`LocalFFmpegQAAdapter`):** Runs real `ffprobe`/`ffmpeg` checks for black frames, audio clipping headroom, resolution, and encoding errors.
  - **System 10 Approval Gatekeeper:** Interactive CLI workflow (`load` → `edit` → `qa` → `next` → `signoff`) that enforces QA policies before final export approval.

## Prerequisites
- **Node.js** (v22.18+; the TypeScript sources are run directly)
- **FFmpeg & FFprobe** installed and available in your system `PATH`

## Quick Start

```powershell
npm install
npm run typecheck
npm test
npm run docs:verify
npm start
