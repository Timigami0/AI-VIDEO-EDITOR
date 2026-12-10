# Installation Guide

## Prerequisites (Phase 2 — Core Foundation)
- **Node.js** `>= 22.0.0` (verified with `v22.23.1`)
- **npm** `>= 10.0.0` (verified with `12.2.3`)
- **Git** (optional for local run, recommended for version control)

> [!NOTE]
> Phase 2 runs entirely offline with SQLite (`node:sqlite`), simulated workers, and a mock AI provider. No Python, Docker, FFmpeg, or paid cloud accounts are required for Phase 2.

## Local Setup

1. Clone or open `C:\Users\PC\Documents\AI-VIDEO-EDITOR`.
2. Install devDependencies:
   ```powershell
   npm install
   ```
3. Copy `.env.example` to `.env` if you wish to customize local paths:
   ```powershell
   Copy-Item .env.example .env
   ```
4. Verify TypeScript & test suite:
   ```powershell
   npm run typecheck
   npm test
   npm run docs:verify
   ```

## Upcoming Phase Prerequisites (Phase 3–4)
- Upgrade Node.js to `win32-x64` if running local headless rendering tests.
- Install FFmpeg (`winget install Gyan.FFmpeg`) for local media fixture inspection.
