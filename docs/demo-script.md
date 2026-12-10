# Demo recording script (2 minutes)

This is a screen recording for the README. The audience is recruiters and engineers who will give it two minutes. Show the product first, then the evidence that it is measured and engineered.

Target length: 2:00. Format: 1440×900 or 1920×1080 at 100 % zoom, 30 fps, mp4, plus a GIF cut of the first 20 s for the README. Narration is optional. Every line below also works as an on-screen caption.

---

## Before you record

**Data and privacy**
- [ ] Use a fresh demo account. Its email shows in the sidebar and on the Account page, so use a throwaway address on a domain you control, or blur it in the edit.
- [ ] Use a synthetic face, or your own face with your own consent. Never use someone else's photos.
- [ ] Never show `.env.local`, a terminal with env values, the Neon console, the Modal dashboard or the Vercel settings.
- [ ] Hide the bookmarks bar, close other tabs, turn off notifications.

**Prepare the data the day before.** Cold starts are slow, so record them ahead and cut.
- [ ] One character with 12–20 accepted photos. Include one photo that will be rejected (two faces, or blurry), so the photo check has something to show.
- [ ] 2–3 finished generations of that character with good ArcFace scores.
- [ ] One finished Ken Burns video. If you show the real model, also one finished LTX-Video clip.
- [ ] If V3 has merged, one clip with a camera preset and an end frame. If V4 has merged, one talking clip.

**Just before**
- [ ] The Modal deployment for the site you record is up (`ops status --env …`). The badge should say "Cloud GPU on demand".
- [ ] The day's budget has room. If it does not, the Generate button is disabled.
- [ ] `VIDEO_ENABLED=true`, and the talking switch if V4 has merged.
- [ ] For LTX-Video clips, the Secret has `CLIPCART_VIDEO_ENGINE=ltx_modal`. A cold clip takes about 90 s.
- [ ] Web app on `http://localhost:3000` or the live site, light theme, signed in.

---

## The script

| Time | Screen | Caption / narration |
|---|---|---|
| **0:00–0:10** | Landing page. Slow scroll to the hero. | "ClipCart keeps one person's face the same across AI images and videos, and measures how well it does it." |
| **0:10–0:25** | Characters → your character. Show the photo grid: accepted photos, the holdout badges, the rejected photo and its reason. | "Upload 10 to 20 photos. Each one is checked for a single, sharp, large-enough face of the same person. A few are held out, only for scoring." |
| **0:25–0:50** | Create page. Pick the character, type a prompt (for example "portrait in a rainy neon street, 35mm"), choose 2 images, press Generate. Show the badge change to "Cloud GPU starting", then the stages ticking (queued, loading model, generating with a progress bar). **Cut** to the finished images. | "Each request wakes a cloud GPU that starts on demand and stops when the queue is empty, so idle costs nothing." (On screen: "about 80 s from a cold start, about 4 cents, sped up".) |
| **0:50–1:00** | Open one image. Point at the ArcFace score pill and the plain-English explanation. | "Every image is scored against the held-out photos with ArcFace, so 'looks like them' is a number." |
| **1:00–1:15** | Press Animate on that image. Pick a motion and an aspect, submit, show the progress, then the player. If you have an LTX clip, play it next. | "Video is a plug-in. The same pipeline runs an ffmpeg placeholder on a CPU, or LTX-Video on a cloud GPU for about 4 cents a clip." |
| **1:15–1:25** | *(Only if V3 has merged.)* The camera preset picker and an end frame, then the clip. | "Camera presets and a start and end frame." |
| **1:25–1:40** | *(Only if V4 has merged.)* Make it talk: type one sentence, pick a voice, submit, then play the clip **with sound**. | "Type a script, pick a voice, and the character says it." |
| **1:40–1:52** | `/leaderboard`. Scroll over the methods table, the confidence intervals and the "Provisional threshold" note. | "A test bench runs every method on the same synthetic people, prompts and seeds. InstantID keeps the identity in 95 % of images; plain SDXL in 2 %. The threshold is marked provisional because its interval was too wide." |
| **1:52–2:00** | GitHub repo: the README with the green CI badge, then the architecture diagram. | "Next.js, Postgres as the queue, Python on Modal. Hostile-tested, about 3,000 tests. Code and numbers are in the repo." |

If a segment is skipped, give its time to the generation and leaderboard segments. Do not stretch the waits.

The leaderboard run is published on the dev site. Record the leaderboard from the site where it is published.

---

## Editing

- Speed up every wait 8–12× and label it ("sped up 10×"). Do not hide the cold start. The numbers are part of the story.
- Blur any email address that appears.
- Keep text on screen for at least 2 s per line.
- Export an mp4 (H.264, no audio unless narrated) and a GIF of the first 20 s, under 10 MB, for the top of the README.
- Put the files where the README's demo placeholder points (for example `docs/media/`). Or upload the mp4 in the GitHub README editor and paste the link it gives you.

## Automated option (V1 only)

`pnpm --filter web demo:record` records the V1 flow with Playwright, with no audio. It uses a fresh demo user and goes landing → character → photos → generate → detail. It writes `raw.webm` and `markers.json` to `demoVideo/raw` (git-ignored). Then this command speeds up the waits:

```
python scripts/demo/postprocess_demo.py RAW.webm MARKERS.json OUT.mp4 --speed 12
```

It needs the web app on port 3000 and a worker that picks up the jobs. It does not cover video, talking or the leaderboard, so use it as a base and record those parts by hand.
