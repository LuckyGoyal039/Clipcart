import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { cookies } from "next/headers";
import { ThemedToaster } from "@/components/themed-toaster";
import { DEFAULT_THEME, THEME_KEY, parseTheme, themeInitScript } from "@/lib/theme-config";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: { default: "ClipCart", template: "%s · ClipCart" },
  description: "Generate images of a person that keep their face, and see how well it matched.",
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
        {children}
        <ThemedToaster />
      </body>
    </html>
  );
}
