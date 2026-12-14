import type { Preview } from "@storybook/nextjs-vite";
import { withThemeByClassName } from "@storybook/addon-themes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import "./preview.css";

/** Components that load data (useApi and friends) need a React Query cache: a fresh one per story, no retries. */
function WithQuery({ children }: { children: React.ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const preview: Preview = {
  // Same mechanism as production: the theme is the `dark` class on <html>.
  decorators: [
    withThemeByClassName({ themes: { light: "", dark: "dark" }, defaultTheme: "light", parentSelector: "html" }),
    (Story) => (
      <WithQuery>
        <Story />
      </WithQuery>
    ),
  ],
  parameters: {
    // Every story is an axe check; a violation fails `pnpm test:sb` (and `sb-dark`).
    a11y: { test: "error" },
    nextjs: { appDirectory: true },
    layout: "padded",
    controls: { matchers: { color: /(background|color)$/i, date: /Date$/i } },
    options: { storySort: { order: ["Tokens", "Actions", "Inputs", "Overlays", "Display", "Data", "Feedback", "Layout", "Leaderboard"] } },
  },
  tags: ["autodocs"],
};

export default preview;
