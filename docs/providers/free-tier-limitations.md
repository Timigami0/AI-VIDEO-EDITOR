# Free-Tier Provider Limitations & Verified Boundaries

This document separates **verified provider limits** from **estimates/unknowns**.

| Provider | Cost Classification | Verified Limits & Terms | Unattended Support |
| :--- | :--- | :--- | :--- |
| **Google AI Studio (Gemini Free Tier)** | `free_tier_limited` | Flash models ~15 RPM / 1M TPM / 1,500 RPD; Pro models ~2–5 RPM / 25–100 RPD (subject to model changes; HTTP `429` on exceed; daily reset midnight PT). **Separate from Google AI Plus consumer subscription.** | API calls allowed within rate limits |
| **Google AI Plus** | `existing_subscription` | Governs consumer Gemini web/mobile features; **does NOT increase Gemini Developer API quotas**. | Consumer UI only |
| **Google Drive API (Standard Tier)** | `existing_subscription` / `free_tier_limited` | ~1 TB user storage; Standard Tier baseline 5,000 req/day per project; 750 GB/day upload cap per user; 5 TB max file size; requires resumable uploads + exponential backoff on `429`/`403`. | Yes (with user-authorized OAuth) |
| **Kaggle Notebooks (Free)** | `free_tier_limited` | ~30+ hours/week rolling GPU quota (e.g., T4x2); interactive sessions time out after ~20m idle; **prohibits persistent web servers or ngrok tunnels**. | Yes, batch commit mode via `kaggle kernels push` |
| **Google Colab (Free)** | `free_tier_limited` | Dynamic unannounced GPU quota (T4 when available); ~90m idle disconnect; **prohibits unattended background runs and anti-idle scripts**. | **No** (interactive only) |
| **Cloudflare Workers (Free)** | `free_tier_limited` | 100,000 requests/day; 10 ms CPU time/request; **no credit card required**. | Yes (control plane API/UI only) |
| **Vercel Hobby** | `free_tier_limited` | Personal, non-commercial use only; throttles/pauses rather than charging; **no credit card required**. | Yes (control plane UI/API) |
| **Render (Free)** | `free_tier_limited` | Web services sleep after 15 min inactivity (~50s cold start); free Postgres expires after 30 days; **no credit card required**. | Yes (control plane only; avoid 30-day DB for durable state) |
