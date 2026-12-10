# ADR-002: Composition Engine — HyperFrames vs. Remotion

**Status:** Accepted (Provisional on Reference Tutorial Inspection)  
**Date:** 2026-12-05

## Context
Both Remotion and HyperFrames render web-based animations frame-by-frame via headless Chromium and encode video using FFmpeg. Integrating both simultaneously creates unnecessary duplication.

## Verified Findings
- **HyperFrames:** Open-sourced under **Apache 2.0** (free for all team sizes). Uses plain HTML, CSS, and GSAP paused timelines (`data-start`, `data-duration`), designed specifically for AI agents to generate animations without React boilerplate.
- **Remotion:** React + TypeScript components (`useCurrentFrame()`), mature ecosystem (6+ years). Free license applies only to individuals, non-profits, educational orgs, or for-profit teams with **<= 3 employees** (paid license required at 4+ employees).

## Decision
1. Abstract composition behind a single `CompositionEngine` port interface.
2. Adopt **HyperFrames** as the primary candidate due to Apache 2.0 licensing and simpler AI-generated HTML/GSAP output.
3. Defer adding a `RemotionCompositionAdapter` until the user's reference tutorial video is inspected; add it only if the tutorial relies on Remotion-specific capabilities and team size remains within free-license terms.
