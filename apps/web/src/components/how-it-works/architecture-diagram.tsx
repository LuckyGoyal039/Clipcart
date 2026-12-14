import type { ReactNode } from "react";

/*
 * The /how-it-works flow diagram: hand-placed SVG (viewBox 1000 x 420) coloured with theme tokens, so it
 * follows light and dark. The numbers on the arrows match the "Step by step" list next to it, which is
 * also the text version for screen readers and small phones.
 */

const TITLE = "fill-fg text-[15px] font-bold";
const SUB = "fill-muted text-[11.5px]";
const LABEL = "fill-fg text-[11.5px] font-semibold";
const EDGE = "fill-none stroke-muted [stroke-width:1.6]";
const EDGE_ACCENT = "fill-none stroke-accent [stroke-width:1.6]";
const EDGE_BG = `${EDGE} [stroke-dasharray:5_5]`;

function Box({ x, y, w, h, title, lines, highlight }: { x: number; y: number; w: number; h: number; title: string; lines: string[]; highlight?: boolean }) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={14} className={highlight ? "fill-surface stroke-accent [stroke-width:2]" : "fill-surface stroke-line-strong [stroke-width:1.5]"} />
      <text x={x + 18} y={y + 30} className={TITLE}>
        {title}
      </text>
      {lines.map((l, i) => (
        <text key={l} x={x + 18} y={y + 52 + i * 20} className={SUB}>
          {l}
        </text>
      ))}
    </g>
  );
}

function Pool({ y, name, use }: { y: number; name: string; use: string }) {
  return (
    <g>
      <rect x={756} y={y} width={208} height={34} rx={8} className="fill-surface-2 stroke-line" />
      <text x={768} y={y + 21} className="fill-fg text-[11.5px] font-semibold">
        {name}
      </text>
      <text x={840} y={y + 21} className="fill-muted text-[11px]">
        {use}
      </text>
    </g>
  );
}

function Num({ n, x, y }: { n: number; x: number; y: number }) {
  return (
    <g>
      <circle cx={x} cy={y} r={10} className="fill-cta" />
      <text x={x} y={y} textAnchor="middle" dominantBaseline="central" className="fill-cta-fg text-[10.5px] font-extrabold">
        {n}
      </text>
    </g>
  );
}

function Label({ x, y, anchor, sub, children }: { x: number; y: number; anchor?: "middle" | "end"; sub?: boolean; children: ReactNode }) {
  return (
    <text x={x} y={y} textAnchor={anchor} className={sub ? SUB : LABEL}>
      {children}
    </text>
  );
}

function LegendLine({ className }: { className: string }) {
  return <i aria-hidden className={`inline-block w-6 border-t-2 ${className}`} />;
}

export function ArchitectureDiagram({ testId }: { testId?: string }) {
  return (
    <figure data-testid={testId} className="rounded-2xl border border-line bg-surface p-4 md:p-5">
      {/* Scrolls sideways on a phone; focusable so keyboard users can scroll it too. */}
      <div role="region" aria-label="Architecture diagram" tabIndex={0} className="overflow-x-auto rounded-lg focus-ring">
        <svg viewBox="0 0 1000 420" role="img" aria-labelledby="arch-svg-title arch-svg-desc" className="block h-auto w-full min-w-[820px]">
          <title id="arch-svg-title">ClipCart architecture</title>
          <desc id="arch-svg-desc">
            The browser uploads photos to object storage through signed links and sends a request to the web app. The web app writes a job to the Postgres jobs table and wakes the AI worker. The worker claims
            the job, runs the model, saves the result to object storage and writes the status back. The browser polls the web app until the result is ready.
          </desc>
          <defs>
            <marker id="how-ah" viewBox="0 0 10 10" refX={9} refY={5} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
              <path d="M0 0 L10 5 L0 10 z" className="fill-muted" />
            </marker>
            <marker id="how-ah-acc" viewBox="0 0 10 10" refX={9} refY={5} markerWidth={7} markerHeight={7} orient="auto-start-reverse">
              <path d="M0 0 L10 5 L0 10 z" className="fill-accent" />
            </marker>
          </defs>

          {/* object storage (top) */}
          <rect x={330} y={22} width={300} height={72} rx={14} className="fill-accent-subtle stroke-accent [stroke-width:1.5]" />
          <text x={350} y={52} className={TITLE}>
            Object storage
          </text>
          <text x={350} y={74} className={SUB}>
            Backblaze B2 · S3 API · photos, images, videos
          </text>

          <Box x={20} y={168} w={150} h={100} title="Browser" lines={["Next.js + React Query", "the person using it"]} />
          <Box x={250} y={168} w={160} h={100} title="Web app" lines={["Vercel · API routes", "checks limits + budget"]} />
          <Box x={490} y={168} w={160} h={100} title="Postgres" lines={["Neon · jobs table", "the work queue"]} />

          {/* AI worker and its pools */}
          <rect x={740} y={118} width={240} height={224} rx={14} className="fill-surface stroke-accent [stroke-width:2]" />
          <text x={758} y={146} className={TITLE}>
            AI worker
          </text>
          <text x={758} y={165} className={SUB}>
            Python · Modal · scales to zero
          </text>
          <Pool y={178} name="CPU pool" use="photo checks" />
          <Pool y={218} name="L4 GPU" use="images, LoRA" />
          <Pool y={258} name="Media pool" use="video, ffmpeg" />
          <Pool y={298} name="Real models" use="LTX · Ditto · Kokoro" />

          {/* 1: browser <-> storage (signed links) */}
          <path d="M95 168 V58 H330" className={EDGE_ACCENT} markerStart="url(#how-ah-acc)" markerEnd="url(#how-ah-acc)" />
          <Num n={1} x={95} y={40} />
          <Label x={112} y={44}>
            upload photo · view results
          </Label>
          <Label x={112} y={78} sub>
            signed links, no server in between
          </Label>

          {/* 2: browser -> web app */}
          <path d="M170 198 H250" className={EDGE} markerEnd="url(#how-ah)" />
          <Num n={2} x={210} y={176} />
          <Label x={210} y={160} anchor="middle">
            request
          </Label>

          {/* 3: web app -> postgres */}
          <path d="M410 198 H490" className={EDGE} markerEnd="url(#how-ah)" />
          <Num n={3} x={450} y={176} />
          <Label x={450} y={160} anchor="middle">
            insert job
          </Label>

          {/* 4: web app -> worker (wake) */}
          <path d="M330 268 V384 H860 V342" className={EDGE_BG} markerEnd="url(#how-ah)" />
          <Num n={4} x={595} y={384} />
          <Label x={612} y={406}>
            wake the worker (only when a job waits)
          </Label>

          {/* 5: postgres -> worker (claim) */}
          <path d="M650 198 H740" className={EDGE} markerEnd="url(#how-ah)" />
          <Num n={5} x={695} y={176} />
          <Label x={695} y={160} anchor="middle">
            claim job
          </Label>

          {/* 6: worker -> storage (save) */}
          <path d="M860 118 V58 H630" className={EDGE_ACCENT} markerEnd="url(#how-ah-acc)" />
          <Num n={6} x={860} y={40} />
          <Label x={760} y={44} anchor="end">
            save image / video
          </Label>

          {/* 7: worker -> postgres (status) */}
          <path d="M740 240 H650" className={EDGE} markerEnd="url(#how-ah)" />
          <Num n={7} x={695} y={258} />
          <Label x={695} y={284} anchor="middle">
            status
          </Label>
          <Label x={695} y={300} anchor="middle" sub>
            and progress
          </Label>

          {/* 8: browser polls web app */}
          <path d="M250 240 H170" className={EDGE_BG} markerEnd="url(#how-ah)" />
          <Num n={8} x={210} y={258} />
          <Label x={210} y={284} anchor="middle">
            poll
          </Label>
          <Label x={210} y={300} anchor="middle" sub>
            every 2 s
          </Label>
        </svg>
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-x-5 gap-y-1.5 text-caption text-muted">
        <span className="inline-flex items-center gap-2">
          <LegendLine className="border-accent" />
          files (signed links)
        </span>
        <span className="inline-flex items-center gap-2">
          <LegendLine className="border-muted" />
          requests and data
        </span>
        <span className="inline-flex items-center gap-2">
          <LegendLine className="border-dashed border-muted" />
          background: wake-up and polling
        </span>
      </figcaption>
    </figure>
  );
}
