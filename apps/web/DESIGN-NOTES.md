# ClipCart web: design notes

Patterns borrowed from AI image tools (Higgsfield's image studio and Soul ID flow, plus common
Midjourney / Leonardo / Krea conventions and write-ups on generation loading states). Only
layout and interaction ideas were borrowed. ClipCart keeps its own name, wordmark, colours
(ember-orange accent on warm off-white, or on ink black in the dark theme) and copy.

- **Identity is an input you choose.** As in Higgsfield's "Character" picker, the composer opens
  with a row of character avatars, so you pick the face before you write the prompt.
- **Composer with settings chips.** The prompt box has inline chips for size, steps and seed,
  plus a collapsible "Advanced" drawer for negative prompt, guidance and identity strength.
  Changing a setting never clears the prompt.
- **Results as a feed above the composer, newest first.** Each card is labelled with its prompt
  and settings, so the history reads like a timeline (Midjourney and Leonardo style).
- **Waiting is designed, not hidden.** The placeholder card keeps the final aspect ratio, has a
  shimmer, and shows named stages that tick off (queued, waking GPU, loading model, generating,
  scoring, saving). It also shows a real progress bar from the worker, an elapsed timer, the
  queue position, and a "usually 1-4 min on the local GPU" hint whose wording changes when a
  run takes long. Polling pauses while the tab is hidden, and the tab title shows when the image
  is done.
- **Blur-to-sharp reveal** when the image arrives. The face-match badge animates in after the
  image.
- **Score as a corner pill.** Each image carries a colour-banded ArcFace pill ("Strong match",
  "Likely same person", ...). The detail view explains in plain English what the number means.
- **Uniform gallery grid with hover overlays.** The grid uses square thumbnails. A bottom
  gradient shows the prompt snippet and character chip, and status badges mark queued, running
  and failed items. Clicking opens a detail view with a metadata side panel (prompt, seed, size,
  steps and timings) and actions (reuse settings, delete).
- **Upload flow with per-file status.** A large drag-and-drop zone leads to a thumbnail grid.
  Each file shows its status (resizing, uploading with a progress bar, uploaded, failed),
  photo tips are shown next to the dropzone, and the consent statement is plain and explicit.
- **Light by default, dark on request.** Light is the default for everyone (the OS setting is
  ignored); a sun/moon toggle sits in the landing header, on the auth pages and next to the user
  card. Both palettes are CSS variables in `globals.css` (light on `:root`, dark on `.dark`), so
  components never pick colours per theme. Text and badges over photos put `.dark` on their own
  element and stay light-on-dark in both themes.

## Dribbble research, Dec 2026

How this was done: searched Dribbble for AI image generator, prompt composer, generation
progress, image gallery, leaderboard table and model benchmark. Dribbble renders shots with
JavaScript and returned empty pages to the automated fetcher, so the notes below come from the
search listings and shot titles/tags, not a close look at each image. The owner should open the
links and paste 6 to 10 better ones if any of these miss. We borrow layout patterns only:
ClipCart keeps its own name, logo, ember/ink palette and plain-English copy.

Format: pattern → where it goes in ClipCart → design-system part.

- **Settings rail + centre feed + prompt bar docked at the bottom** (image generator dashboards:
  [Excellent Webworld](https://dribbble.com/shots/24722629-AI-Image-Generator-Dashboard),
  [Odama](https://dribbble.com/shots/21921612-Dashboard-Image-Generation)) → studio: method and
  size on the left rail from 1280px, results in the middle, prompt docked at the bottom with a
  sticky Generate button → `SegmentedControl`, `FormFields`, `Button`, `Kbd` (Ctrl+Enter hint).
- **Style / aspect chips next to the prompt editor** ([MuseAI](https://dribbble.com/shots/27913346-MuseAI-AI-Chatbot-Image-Generator-Mobile-App-UI-Design))
  → composer pickers for face method, image count and size → `SegmentedControl` (radio mode).
- **Prompt suggestions in the empty state** (MuseAI; [AI prompt search](https://dribbble.com/search/ai-prompt-design))
  → studio and gallery empty states offer 3 to 4 sample prompts → `EmptyState` `suggestions`.
- **Step rail plus a bar while generating** ([AI progress bar tag](https://dribbble.com/tags/ai-progress-bar))
  → the live generation card: queued → loading model → generating → scoring, with an elapsed
  pill and a blurred placeholder → `Stepper`, `Progress`, `ImageFrame state="loading"` + `reveal`.
- **Uniform grid with hover action bar and pressed filter chips** ([image generation tag](https://dribbble.com/tags/image-generation))
  → gallery: square thumbnails, status badge top-left, score pill bottom-left, filters as
  pressed buttons (never tabs) → `MediaGrid`, `ImageFrame` overlay slots, `StatusBadge`,
  `SegmentedControl mode="pressed"`, `LoadMore`.
- **Two-pane detail** (same listings) → generation detail: big image left, metadata and score
  explainer right → `Card`, `ScoreMeter`, `LinkButton` ("Full size", "Open details").
- **Top-3 medals and a sticky rank column** ([Hawl leaderboard](https://dribbble.com/shots/23497051-Leaderboard-Gaming-Dashboard),
  [ranking tables](https://dribbble.com/search/ranking-table)) → `/bench` leaderboard →
  `Table` with a `sticky` rank column and a medal `Badge` for ranks 1 to 3.
- **Inline score bar inside the table cell** ([leaderboard search](https://dribbble.com/search/leaderboard))
  → mean ArcFace column → `ScoreMeter` with band ticks at 0.25 / 0.40 / 0.55.
- **Stat row above the table** ([goal-tracking leaderboard](https://dribbble.com/shots/24974035-Game-Leaderboard-Dashboard-for-Goal-Tracking-Performance))
  → bench header: best method, mean ArcFace, face-found %, images scored → `StatRow` + `Stat`.
- **Sort and filter affordances on data tables** ([data table collection](https://dribbble.com/nurgul/collections/4452843-Data-Table))
  → sortable headers with an arrow, filters synced to the URL → `Table` (`aria-sort` buttons),
  pressed filters; row detail in a side `Drawer`.
- **"How we measure" note beside results** (benchmark dashboards) → `/bench` → `Callout`.

Not borrowed, on purpose: neon/purple "AI" gradients and glassmorphism everywhere (we keep the
ember accent and quiet surfaces; glass only for pills over photos), chat-bot layouts (ClipCart is
not a chat), credit/coin counters and upsell banners, gamer-style avatars and XP bars on the
leaderboard (ours ranks methods, not people), auto-playing carousels, and tiny low-contrast grey
text (every text pair is checked to 4.5:1 in both themes, see Tokens/Contrast in Storybook).
