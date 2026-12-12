import { ArrowRight, BookOpen, Sparkles } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { cache } from "react";
import { Badge } from "@/components/ds/badge/badge";
import { Card } from "@/components/ds/card/card";
import { ImageFrame } from "@/components/ds/image-frame/image-frame";
import { LinkButton } from "@/components/ds/link-button/link-button";
import { PublicHeader } from "@/components/leaderboard/public-header";
import { VideoPlayer } from "@/components/video/video-player";
import { SITE_NAME } from "@/lib/site";
import { findShared, type SharedItem } from "@/server/share";

type Props = { params: Promise<{ token: string }> };

const TITLE = "Made with ClipCart";

/** One database read per request, shared by the metadata and the page. */
const load = cache((token: string): Promise<SharedItem | null> => findShared(token));

/** The first n code points (never half an emoji). */
const short = (s: string, n: number) => {
  const cps = [...s];
  return cps.length > n ? `${cps.slice(0, n).join("")}…` : s;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  const item = await load(token);
  const robots = { index: false, follow: false };
  if (!item) return { title: { absolute: `Not found · ${SITE_NAME}` }, robots };
  const description = short(item.prompt, 160);
  // A same-origin route streams the picture: a presigned URL would expire while the card is still cached.
  const size = item.kind === "image" ? item.images[0] : item;
  const image = { url: `/s/${token}/og`, alt: TITLE, ...(size.width && size.height ? { width: size.width, height: size.height } : {}) };
  return {
    title: { absolute: TITLE },
    description,
    robots,
    openGraph: { type: "website", siteName: SITE_NAME, url: `/s/${token}`, title: TITLE, description, images: [image] },
    twitter: { card: "summary_large_image", title: TITLE, description, images: [image] },
  };
}

/**
 * A shared image or video, for anyone with the link (no login). Shows only the media, the prompt and the date:
 * nothing about the owner. Rendered per request, so a link stops working the moment sharing stops.
 */
export default async function SharePage({ params }: Props) {
  await connection();
  const { token } = await params;
  const item = await load(token);
  if (!item) notFound();
  const media = `/s/${token}/media`;
  const label = item.kind === "video" && item.talking ? "Talking video" : item.prompt;
  const created = item.createdAt.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

  return (
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <PublicHeader pathname="/s" />
      <main id="main" className="mx-auto w-full max-w-6xl flex-1 px-page-x pb-section pt-8 md:pt-12" data-testid="share-page" data-kind={item.kind}>
        <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="min-w-0 space-y-3">
            {item.kind === "video" ? (
              <VideoPlayer url={`${media}/video`} poster={`${media}/poster`} width={item.width} height={item.height} label={label} className="mx-auto w-full max-w-3xl" />
            ) : (
              <>
                <ImageFrame
                  src={`${media}/image-${item.images[0].position}`}
                  alt={item.prompt}
                  ratio={{ width: item.images[0].width, height: item.images[0].height }}
                  className="mx-auto w-full max-w-3xl rounded-panel shadow-raised ring-1 ring-line"
                  slotProps={{ img: { "data-testid": "share-image" } }}
                />
                {item.images.length > 1 && (
                  <ul className="mx-auto grid w-full max-w-3xl grid-cols-3 gap-3" aria-label="More images">
                    {item.images.slice(1).map((im) => (
                      <li key={im.position}>
                        <ImageFrame
                          src={`${media}/image-${im.position}`}
                          alt={`${short(item.prompt, 60)} (image ${im.position + 1})`}
                          ratio={{ width: im.width, height: im.height }}
                          loading="lazy"
                          radius="md"
                          className="ring-1 ring-line"
                          slotProps={{ img: { "data-testid": "share-image" } }}
                        />
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>

          <aside aria-label="About this creation" className="min-w-0 space-y-4">
            <Card className="space-y-4">
              <Badge tone="accent" size="md" icon={Sparkles}>
                {item.kind === "video" ? (item.talking ? "Talking video" : "Video") : "Image"}
              </Badge>
              <h1 className="text-h3">{TITLE}</h1>
              <div>
                <h2 className="mb-1 text-label uppercase text-muted">{item.kind === "video" && item.talking ? "Script" : "Prompt"}</h2>
                <p dir="auto" className="whitespace-pre-wrap break-words text-base leading-relaxed text-fg wrap-anywhere" data-testid="share-prompt">
                  {item.prompt}
                </p>
              </div>
              <p className="text-caption text-muted">
                Created <time dateTime={item.createdAt.toISOString()}>{created}</time>
              </p>
            </Card>

            <Card className="space-y-3" testId="share-cta">
              <p className="text-base font-medium text-fg">Make one with your own face</p>
              <p className="text-body text-muted">
                {SITE_NAME} keeps one person&apos;s face across AI images and short videos, and scores how well it matched.
              </p>
              <div className="flex flex-wrap gap-2">
                <LinkButton href="/sign-up" size="md" trailingIcon={ArrowRight} testId="share-make-your-own">
                  Make your own
                </LinkButton>
                <LinkButton href="/how-it-works" size="md" variant="secondary" leadingIcon={BookOpen} testId="share-how-it-works">
                  How it works
                </LinkButton>
              </div>
            </Card>
          </aside>
        </div>
      </main>
    </div>
  );
}
