# ClipCart

Generate images of a person that keep their face consistent across prompts, and **measure** how well each method does it.

> Status: design done, build starting. Nothing runs yet.

## What V1 does

- Upload 15–20 photos of one person (with their consent) to create a **character**.
- Generate new images of that character from a text prompt.
- Compare 4 face-consistency methods on SDXL: prompt only, InstantID, LoRA, LoRA + InstantID.
- Score every image for identity (ArcFace / FaceNet), prompt match (CLIP), speed and cost.
- A repeatable **test bench** with held-out photos, fixed prompts and seeds, and confidence intervals, published as a public leaderboard.

## Stack

| Part | Choice |
|---|---|
| Web + API | Next.js on Vercel |
| Auth | Better Auth (Google) |
| Database | Neon Postgres + Drizzle, pgvector |
| Files | Neon Object Storage (S3-compatible) |
| GPU worker | Modal (Python, diffusers) |
| Job queue | Postgres table (`FOR UPDATE SKIP LOCKED`) |

## Docs

- [Requirements research](docs/01-requirements-research.md)
- [System design and decisions](docs/02-system-design.md)
- [API spec (OpenAPI 3.1)](docs/api/openapi.yaml)

## Local setup

Copy `.env.example` to `.env.local` and fill in the values. Setup steps will be added as the code lands.
