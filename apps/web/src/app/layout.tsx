import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { cookies } from "next/headers";
import { Toaster } from "@/components/ds/toast/toast";
import { QueryProvider } from "@/components/query-provider";
import { SITE_DESCRIPTION, SITE_NAME, SITE_TAGLINE, shareMetadata, siteUrl } from "@/lib/site";
import { DEFAULT_THEME, THEME_KEY, parseTheme, themeInitScript } from "@/lib/theme-config";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  metadataBase: siteUrl(),
  applicationName: SITE_NAME,
  title: { default: `${SITE_NAME}: ${SITE_TAGLINE}`, template: `%s · ${SITE_NAME}` },
  description: SITE_DESCRIPTION,
  // No canonical here: it would be inherited by every page. Public pages set their own.
  ...shareMetadata({ description: SITE_DESCRIPTION }),
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The cookie mirrors the saved choice so the first HTML already has the right class.
  const theme = parseTheme((await cookies()).get(THEME_KEY)?.value) ?? DEFAULT_THEME;
  return (
    <html
      lang="en"
      // The inline script may change the class before hydration (localStorage wins over the cookie).
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased${theme === "dark" ? " dark" : ""}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-full bg-bg text-fg">
        <QueryProvider>{children}</QueryProvider>
        <Toaster />
      </body>
    </html>
  );
}
