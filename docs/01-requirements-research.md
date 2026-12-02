# ClipCart — Step 2: Requirements Research (Reference: Higgsfield.ai)

> Status: Research complete · Date: 2026-12-01
> Purpose: Understand what Higgsfield.ai does, at a detailed high level, so we can decide ClipCart's scope in Step 3.
> Sources: higgsfield.ai (llms.txt, help center, pricing.md dated 2026-12-01, pricing blog Oct 2026) plus third-party reviews. Model versions and prices change often, so treat specific numbers as a snapshot.

---

## 1. What Higgsfield is (one paragraph)

Higgsfield is a **browser-based AI creative studio for generating images and videos**. Its core idea: **one subscription and one credit wallet give access to many AI models**, its own (Soul, Speak, Genjutsu) and third-party ones (Sora, Veo, Kling, Seedance, Nano Banana, FLUX, and others). On top of those models it adds **creative tools that ordinary users can drive**: cinematic camera controls, consistent characters, lip-sync avatars, product-to-ad generation, and about 90 one-click "apps" or effect templates. It is used by creators, marketers, and brands for social video, ads, AI influencers, and short films. It reports 20M+ users (self-reported).

**Business model:** credit-based SaaS subscription (Free → Starter → Plus → Ultra → Team/Scale/Enterprise), plus credit top-ups, plus a separately billed API.

**Key insight for ClipCart:** Higgsfield does **not** train most of the models it offers. It is mostly an **aggregator + UX layer + workflow layer** over third-party model APIs, with a few in-house models that set it apart. That aggregator approach is the realistic one for us to copy.

---

## 2. Target users & core use cases

| Persona | What they want | Higgsfield features they use |
|---|---|---|
| Social creator (TikTok/Reels/Shorts) | Viral, cinematic short clips quickly | Create Video, camera-motion presets, Apps/effects, Community |
| Marketer / D2C brand | Product ads and UGC-style videos at scale | Marketing Studio, Click-to-Ad, UGC builder, product apps (Packshot, Bullet Time, Billboard…) |
| AI influencer operator | The same face across hundreds of posts | Soul ID, Character, AI Influencer Studio, Lipsync Studio |
| Filmmaker / storyteller | Multi-shot scenes with camera control | Cinema Studio, Storyboard, Keyframes, Start/End frame |
| Agency / team | Shared credits, collaboration, governance | Team/Scale/Enterprise plans, Canvas, shared assets |
| Developer / automation | Generate programmatically | API, MCP server, CLI |

---

## 3. Feature inventory (grouped into modules)

### 3.1 Generation workspaces (the core)

| Module | What it does | Input → Output |
|---|---|---|
| **Create Image** | Text-to-image and image-to-image using a model picker (Soul, Nano Banana, FLUX, GPT Image, Seedream…) | Prompt (+ optional reference images, aspect ratio, resolution, count) → images |
| **Create Video** | Text-to-video and image-to-video using a model picker (Sora 2, Veo 3.1, Kling 3.0, Seedance 2.x, WAN, Grok Imagine…) | Prompt + optional start image → video (5–30s, 480p–4K, some with native audio) |
| **Start & End Frame** | Generate a video that moves from frame A to frame B | 2 images + prompt → video |
| **Keyframes** | Drive generation from several keyframes | N images → video |
| **Cinema Studio** (flagship) | "Virtual camera" generation: choose a camera body, lens, focal length, and motion preset (dolly, crash zoom, orbit, bullet time…), plus multi-shot scenes | Prompt/image + camera settings → cinematic image/video |
| **Storyboard Generator** | Plan a multi-scene sequence with consistent characters, then generate each shot | Script/idea → storyboard frames → clips |
| **Mixed Media** | Stylized or experimental composites (mixed art styles over video) | Video/image + preset → stylized video |

### 3.2 Character & identity (key differentiator)

| Module | What it does |
|---|---|
| **Soul ID** | Train a personal character from about 10–20 photos; then reuse that exact face in any image or video prompt. |
| **Character workspace / Soul Cast** | Create AI actors or characters from scratch; character sheets (multiple angles). |
| **AI Influencer Studio** | Manage AI influencer personas and their asset libraries. |
| **Face Swap / Video Face Swap / Character Swap / Recast** | Swap a face or character into an existing image or video. |

### 3.3 Talking avatars, lip-sync & audio

| Module | What it does |
|---|---|
| **Lipsync Studio** | Make a character speak a script or uploaded audio; UGC-style talking clips. |
| **Higgsfield Speak (2.0)** | Talking-head/avatar video generation (paid plans). |
| **Higgsfield Audio** | Voiceover, voice cloning, translation/dubbing. |

### 3.4 Editing & enhancement tools

| Tool | What it does |
|---|---|
| Image Editing / Inpaint | Select a region and replace or modify it with a prompt |
| Draw to Edit / Draw to Video | Sketch over an image to guide the edit or the motion |
| Video Edit | Change scenes or shots in an existing video |
| Animate | Animate a still image; smart replacement of an element in video |
| Upscale | Image/video upscaling and cleanup |
| Relight | Change light direction, colour, brightness |
| Angles / Shots / Zooms | Generate new camera angles, 9 shots, or 9 zoom levels from one image |
| Expand image | Outpainting |
| Background remover | Image and video |
| Color grading | Temperature, contrast, grain, mood |
| Skin enhancer, Headshot generator | Portrait touch-up and professional headshots |

> Gap noted by reviewers: **there is no timeline video editor.** Users export and finish in CapCut or Premiere. This is a possible ClipCart differentiator.

### 3.5 Marketing & ads (a strong fit for the "ClipCart" name)

| Module | What it does |
|---|---|
| **Marketing Studio** | Paste a **product URL** (or upload a product image). The system scrapes the name, description, and images, then generates a finished ad in **UGC, unboxing, tutorial, or TV-spot** format with AI presenter, voice, and lip-sync. |
| **Click to Ad** | One-click product link → UGC or professional video ad. |
| **UGC Builder / UGC Factory** | Produce many UGC-style ad variations with AI people. |
| **Product apps** | Packshot, Bullet Time (spin), Giant Product, Billboard/Truck/Graffiti/Fridge ad, Macro shot, ASMR promo, Poster, Freezing, and more. |
| **AI Stylist / Outfit Swap** | Virtual try-on for fashion. |

### 3.6 Apps (one-click templates/effects)

- About **94 apps in 22 collections** (Professional camera moves, Enhance & Style, Face & Identity, Video Editing, Ads & Products, Games & Characters, VFX, ASMR, Art Styles, Viral, 3D, Trending…).
- Each app is essentially a **preset**: a fixed model, a hidden prompt template, and parameters. The user supplies only a photo or product (sometimes a short text).
- Apps drive virality and SEO (one landing page per app) and are cheap to add once the generation engine exists.

### 3.7 Workflow & agents

| Module | What it does |
|---|---|
| **Canvas** | Node-based board to chain models (image → upscale → video → lipsync), real-time collaboration, save as reusable templates. |
| **Supercomputer / Assist / Chat** | AI agent: describe a goal in plain language; it plans, picks models, generates assets, shows the credit cost first, and can run batches and recurring tasks. |
| **Moodboard** | Saved visual or style references reused across generations. |

### 3.8 Community, discovery & growth

- **Community feed**: public showcase of generations; per-model feeds; "remix" or reuse prompts.
- **Motion Library**: gallery of camera-motion presets with sample videos.
- **Contests**, **Original Series** (AI-native shows), **Earn** (creator monetization program).
- **Academy** (free courses and certificates), Blog, Help Center, Changelog.
- Heavy **SEO**: a landing page per model, per app, and per use case.

### 3.9 Developer & access surfaces

- **Web app** (primary), **mobile app** (iOS/Android; the "Diffuse" app).
- **Public API**: pay-per-generation, separate dollar balance (subscription credits do not apply).
- **MCP server + CLI**: lets AI agents (Claude, Cursor) trigger generations.

---

## 4. AI models offered (snapshot, Dec 2026)

**In-house:** Soul 2.0 / Soul Cinema / Soul Cast (images), Soul ID (identity), Higgsfield Speak 2.0 (avatar video), Genjutsu (video).

**Third-party image:** Nano Banana / Nano Banana 2 / Nano Banana Pro (Google), GPT Image (OpenAI), FLUX.2 Pro/Max (Black Forest Labs), Seedream 4.5/5.0 (ByteDance), Kling O1 Image.

**Third-party video:** Sora 2 (OpenAI), Veo 3 / 3.1 (Google, native audio), Kling 3.0 (and 4.0 announced), Seedance 2.0 / 2.5 (ByteDance), WAN 2.5/2.6 (Alibaba), MiniMax Hailuo, Grok Imagine (xAI).

> For ClipCart: these are reachable through provider APIs or aggregators (fal.ai, Replicate, official vendor APIs). Our cost per generation comes from these vendors, which drives our credit pricing.

---

## 5. Monetization & pricing mechanics

### 5.1 Plans (individual, from pricing.md, 2026-12-01)

| Plan | Price | Credits/mo | Parallel jobs | Notable |
|---|---|---|---|---|
| Free | $0 | 0 (a few free gens) | 1 | Watermark, limited models |
| Starter | $19/mo | 270 | 2 video / 4 image | Commercial use, no Speak/UGC/Start-End frame |
| Plus | $59/mo ($45 annual) | 1,200 | 6 / 8 | All models & features |
| Ultra | $129/mo ($90 annual) | 3,000 | 8 / 8 | Also 6k and 9k credit tiers |

**Business:** Team ($79/seat, 1,000 credits/seat, shared pool), Scale ($169/seat, 2,500 credits/seat, SSO, admin spend controls, priority queue), Enterprise (custom: SOC 2, no training on data, indemnification, SLA, audit logs).

### 5.2 Credit system rules (important for our design)

- Every generation costs credits based on **model × duration × resolution × number of outputs**. Examples: FLUX.2 Pro image = 1, Nano Banana Pro = 2, Seedance 2.0 5s 720p = 30, Veo 3 8s with audio = 58, Marketing Studio 10s UGC ad = 70.
- Spend order: subscription credits first, then purchased packs (soonest expiry first).
- Subscription credits **reset each cycle** (no rollover). Top-up packs expire after 90 days. Auto-refill is available.
- **Failed generations are refunded**; completed ones are not.
- **"Unlimited" mode**: some models cost 0 credits on certain plans (for 7 or 365 days), run in a slower standard queue, are web-only, and have fair-use rules (no automation or resale).
- **Concurrency limits** per plan (parallel jobs), plus a **priority queue** for paid credit jobs.
- Upgrades apply immediately; downgrades apply at period end. Prices adjust by region and exclude VAT.

---

## 6. Platform-level (non-feature) requirements implied

| Area | Requirement |
|---|---|
| Auth & accounts | Email/Google login, profiles, workspaces (personal + team), roles, SSO (enterprise) |
| Billing | Subscriptions (monthly/annual), credit ledger, top-ups, auto-refill, refunds on failure, regional pricing, tax/VAT |
| Job orchestration | Async job queue, provider routing per model, retries, status polling/webhooks, concurrency limits per plan, priority queues |
| Model gateway | Unified internal interface over many vendor APIs (params differ per model); per-model cost table |
| Storage & CDN | Store uploads and generated media (S3/R2 + CDN), thumbnails, previews |
| Assets library | History of all generations, folders, favourites, download, reuse as input |
| Safety & moderation | Prompt and image moderation, NSFW filters, face/likeness consent for Soul ID, IP checks (they offer a "Similarity Score" app), watermarking on free tier |
| Community | Public/private visibility, feed, likes, remix, contests |
| Analytics & admin | Usage dashboards, spend controls, audit logs, internal admin panel for apps/presets/pricing |
| Performance | Real-time progress UI, generation in the background, notifications when done |
| SEO/marketing | Landing pages per model, app, and use case; blog; academy |
| API | Public REST API + keys + separate billing, MCP server |

---

## 7. High-level system picture

```
            ┌──────────── Web app (Next.js) / Mobile ────────────┐
            │  Create Image · Create Video · Cinema · Character   │
            │  Lipsync · Marketing Studio · Apps · Canvas · Feed  │
            └───────────────────────┬────────────────────────────┘
                                    │
                      API backend (auth, billing, credits)
                                    │
                   Job queue + orchestrator (async workers)
                                    │
           ┌────────────── Model gateway (adapters) ──────────────┐
           │ Sora · Veo · Kling · Seedance · WAN · FLUX · Nano...  │
           │ + own pipelines (character LoRA, lipsync, TTS)        │
           └───────────────────────┬──────────────────────────────┘
                                   │
                 Object storage + CDN (uploads & outputs)
```

---

## 8. Suggested ClipCart scope tiers (input for Step 3)

This is a proposal for discussion, not a decision.

**MVP (must have)**
1. Auth, user dashboard, assets library
2. Create Image + Create Video using 3–5 models through one aggregator API
3. Credit wallet + Stripe/Razorpay subscriptions + per-model cost table + refund on failure
4. Async job queue with live status
5. 10–15 "Apps" (preset templates), especially product/ad ones that fit the ClipCart name
6. Basic moderation

**V2 (differentiators)**
- Marketing Studio–style **product URL → video ad** (fits "ClipCart" best)
- Consistent character (Soul ID equivalent, using LoRA or reference-based models)
- Lipsync + TTS avatar videos
- Camera-motion presets (Cinema Studio lite)
- Community feed

**V3 (advanced)**
- Canvas node workflows, AI agent (Supercomputer-like), team workspaces, public API/MCP, mobile app, a lightweight timeline editor (a gap Higgsfield leaves open)

---

## 9. Open questions to answer in Step 3

1. **Positioning:** a general creative studio like Higgsfield, or **e-commerce/product-ad focused** (the name "ClipCart" suggests this)?
2. **Target market & payments:** India-first (Razorpay, INR pricing) or global (Stripe, USD)?
3. **Model access:** one aggregator (fal.ai/Replicate) for speed, or direct vendor APIs for margin?
4. **Budget:** generation costs are real money per test. What is the monthly dev/test budget?
5. **Platforms:** web-only first? (recommended)
6. **Tech stack preference:** e.g., Next.js + Node/Python workers + Postgres + S3/R2?
7. **Own models:** none at the start (recommended), or a custom fine-tuned model later?
