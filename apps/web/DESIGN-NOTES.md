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
