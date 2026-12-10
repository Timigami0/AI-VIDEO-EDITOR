# ADR-001: Modular Monolith Control Plane in TypeScript (Node.js v22) + Python Batch Workers

**Status:** Accepted  
**Date:** 2026-12-05

## Context
The local control environment (Windows 11, Intel i5-6300U, 16 GB RAM) has Node.js v22.23.1 and Git installed, while Python and FFmpeg are not installed locally. The target architecture requires a lightweight control plane capable of running locally or on zero-card free cloud hosts (Cloudflare Workers, Vercel, Render) and dispatching heavy AI/video jobs to remote GPU environments (e.g., Kaggle).

## Decision
- Build the **Control Plane** as a **Modular Monolith in strict TypeScript on Node.js v22 LTS**.
- Use Node.js built-ins (`node:test`, `node:sqlite`, `node:crypto`, native type stripping) to minimize external dependencies and eliminate C++ native build friction.
- Decouple compute execution behind versioned JSON contracts (`WorkerJobContract` / `WorkerResultContract`) so remote **Python GPU batch workers** can run Whisper, FFmpeg, and frame analysis independently.

## Consequences
- **Positive:** Phase 2 foundation runs and tests immediately on the existing laptop without requiring local Docker, Python, or external DB servers. Zero-card serverless deployment remains straightforward in Phase 6.
- **Negative / Risk:** Node.js locally is `win32-ia32` (32-bit), which limits memory to ~2 GB and blocks some `x64`-only binaries. Must upgrade to `win32-x64` before running local headless browser rendering in Phase 4.
