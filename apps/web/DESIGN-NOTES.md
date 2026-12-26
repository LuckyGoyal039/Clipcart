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

## Pages on the design system (E2, Dec 2026)

Every page now builds on `src/components/ds` and the tokens in `src/styles/tokens` (globals.css
only imports them). App code uses `cn` from `@/components/ds/_internal/cn`; a lint rule blocks the
old `@/components/ui/*` kit and `@/lib/cn`. Domain presets live in `src/lib/ui-config`:
`nav.ts` (the sidebar), `generation-status.ts`, `photo-status.ts` (photo check badges, labels and
tooltips) and `composer-fields.ts` (the composer's advanced settings as a FormFields config).

What each page uses:

- **Shell** (`components/app-shell.tsx`): ds `AppShell` from `APP_NAV`, a user card (Avatar, Sign
  out, ThemeToggle `theme-toggle`), `theme-toggle-mobile` in the phone top bar, the menu in a Drawer.
- **Landing**: a studio preview card made of real parts (ImageFrame + ScoreBadge, Progress,
  Stepper), how-it-works Cards, a ScoreMeter legend of the bands, the ds Footer. The two faces are
  the repo's synthetic SDXL fixtures (`public/samples`, provenance in ai_worker/core/tests/fixtures).
- **Sign in / sign up**: split layout (product panel from `lg`), Card + Field + Input + Alert + Button.
- **Create**: a sticky rail from 1280px (character SegmentedControl + composer) beside the feed.
  The composer uses container queries, so the same component fits the rail, the character page and
  a phone. Pickers are SegmentedControls in radio mode; advanced settings are FormFields.
- **Generation card / detail**: Card, StatusBadge, Progress + a vertical Stepper of the stages,
  Alerts for partial and failed runs, ImageFrames with score pills, a ConfirmDialog for Delete.
- **Gallery**: pressed-mode SegmentedControl filters (still buttons named Done, Running, …),
  ImageFrame tiles, LoadMore.
- **Characters, new character, character page**: ImageFrame tiles, Dropzone + UploadGrid (native
  `photo-input`), the native consent Checkbox, PageHeader with a leading cover photo, StatusBadge
  for photo checks, ConfirmDialog for photo and character deletes.

Deletes now ask in a ConfirmDialog (role `alertdialog`, focus on Cancel) instead of `confirm()`;
the specs that deleted things press the dialog's Delete button (`confirmDelete()` in
`e2e/photos/ui-helpers.ts`).

### Slots for later tracks

**Track G (Google login): wired (merged from dev, PR #13).**

- `(app)/layout.tsx` passes `googleEnabled` to `AppShell` (`components/app-shell.tsx`). When it is on,
  the shell puts a "Google sign-in" link (KeyRound icon, `nav-connect-google`, `aria-current="page"` on
  `/connect-google`) in the ds AppShell's `navFooter` slot under the nav links, the same link without
  the test id in `mobileNavFooter` (the phone menu), and a key-icon link named "Google sign-in" in
  `mobileActions` (the phone top bar, a `<header>` banner). More actions can still be passed as `navFooter`.
- `AuthForm` takes `googleEnabled` and `oauthError`; with Google on it fills its `extraActions` slot
  with "Continue with Google" (`auth-google`) and the "or" divider, inside the form, above the email
  field. Errors (including the 429 text) go to the `auth-error` Alert. Another sign-in method can be
  passed as `extraActions` instead.
- `/connect-google` is PageHeader + Card + Alert (`connect-google-error`) + the `connect-google`
  button; `google-linked` / `google-linked-detail` show the connected state. `/oauth-error` is a
  redirect route (no page).

**Track I (housekeeping): wired (merged from PR #17).**

- "Account" is in `APP_NAV.primary` (`/account`, UserRound icon), in the sidebar and the phone
  menu, plus an "Account" icon link in the phone top bar. The page is PageHeader
  + an email Card + a "Danger zone" Card (`danger-zone`). "Delete my account" (`account-delete-*`)
  opens a native modal `<dialog>` (the specs check `dialog[open]` and `:modal`) dressed like the ds
  Dialog, with ds Field/Input for the typed email and password, an Alert for errors and a danger Button.
- The GPU worker badge (`worker-status`, `data-state`, role status, tooltip) is a ds Badge in the
  AppShell `status` slot above the user card; on phones it is `worker-status-mobile` in the top bar
  (`mobileActions`), dot-only below 640px with the label kept for screen readers and the tooltip.
  `mobileStatus={null}` keeps it out of the phone menu so it is not shown twice.

**Leaderboard (merged from PR #18).** `APP_NAV.secondary` holds Leaderboard (`nav-leaderboard`,
under a divider in the sidebar and the phone menu), and the phone top bar adds a Leaderboard icon
link from 640px. `PUBLIC_NAV` drives the landing header link (`public-nav-leaderboard`) and the
leaderboard's own public header; the landing hero has `landing-leaderboard-link`.

The ds `AppShell` stories `WithSlots` and `WithSlotsMobile` show both slots filled.

## New video from a story (Dec 2026)

"Videos" is a sidebar item now (`nav-videos`, Clapperboard; it also owns `/videos/*` and the storyboard `/story`, which
the Gallery item no longer claims). The list keeps its look; "New video" (`videos-new`) is the page's primary action.

`/videos/new` is one page in two steps (the old `?generationId/imageId/characterId/photoId` links still go to Create >
Video). Kept simple on purpose: one form, one estimate line, no extra settings.

- **Write** (`components/video/script-writer.tsx`): "Add your story" (a monospace Textarea with a sample placeholder and a
  collapsible "Format tips"), the live line `about 4 min 20 s · 52 scenes · 3 characters` (`script-estimate`, never
  above 12 min and never a warning: a longer story is cut), problems listed by line number, "Add images (optional)" (ds
  Dropzone + UploadGrid, up to 8, kept in memory only) with the face-use ConsentCheckbox once an image is added, the
  Narrator Switch (locked on when nobody speaks), Shape (SegmentedControl) and an optional Style. A small link offers
  the storyboard (`/story`) to pick every shot by hand.
- **Cast** (`components/video/script-cast.tsx`): one Card per on-screen character: the picture (ImageFrame) with a
  source SegmentedControl (AI portrait with Make / Re-roll, My image, My character), the description (shapes the
  portrait), a gender chip (Woman / Man / Neutral) and a native voice Select (that gender's voices first). An uploaded
  image becomes the character "<Name> (story)" through the normal character and photo APIs, one at a time, and only in a
  free character slot; a refused photo or a full slot switches the row to an AI portrait and says why in a warn Alert.
  A Narrator row picks its voice. "Generate video" is on once every picture is ready.
- **Video page**: the story scrolls in its own focusable box; `ScriptProgress` (`script-progress.tsx`) shows Pictures /
  Voices / Scenes counters while it is made (voices and pictures are one "Preparing" step), a chip per character with its
  picture and voice, the coherency score once finished, and "Story cut at line N (12-minute limit)" when it was cut. No
  character link and no Source button (the video has no single character or source image). Tiles say "Story" and
  "Story video" and cut the story to one line.
- The draft (story, choices, portraits, the Generate idempotency key) lives in localStorage per user
  (`hooks/use-script-draft.ts`), cleared after Generate and on sign-out.
