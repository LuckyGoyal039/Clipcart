import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { REAUTH_REQUIRED_DETAIL } from "@/lib/account-delete";
import { DeleteAccount } from "./delete-account";

const EMAIL = "ana@example.com";

/** Bodies the dialog sent to DELETE /api/v1/account in the current story (the fetch stub below fills it). */
const sent: unknown[] = [];

/** Answers DELETE /api/v1/account with `status`/`body` for one story; everything else goes to the real fetch. */
function stubDelete(status: number, body: unknown) {
  return () => {
    sent.length = 0;
    const real = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/account") && init?.method === "DELETE") {
        sent.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/problem+json" } });
      }
      return real(input, init);
    };
    return () => {
      globalThis.fetch = real;
    };
  };
}

const meta = {
  title: "Account/DeleteAccount",
  component: DeleteAccount,
  args: { email: EMAIL, check: "password", googleEnabled: true },
  parameters: { layout: "centered" },
} satisfies Meta<typeof DeleteAccount>;
export default meta;
type Story = StoryObj<typeof meta>;

async function openDialog(canvasElement: HTMLElement) {
  await userEvent.click(within(canvasElement).getByRole("button", { name: "Delete my account" }));
  const dialog = await within(canvasElement).findByRole("dialog", { name: "Delete your account?" });
  return { dialog, d: within(dialog) };
}

/** A password user (unchanged): email and password, the submit stays off until both are there. */
export const PasswordUser: Story = {
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    const submit = d.getByRole("button", { name: "Delete everything" });
    await expect(submit).toBeDisabled();
    await userEvent.type(d.getByLabelText("Type your email to confirm"), EMAIL.toUpperCase());
    await expect(submit).toBeDisabled();
    await userEvent.type(d.getByLabelText("Password"), "password123");
    await expect(submit).toBeEnabled();
    await expect(d.queryByTestId("account-delete-fresh-note")).toBeNull();
    await expect(d.queryByTestId("account-delete-reauth")).toBeNull();
  },
};

/** Google sign-up, signed in a few minutes ago: no password field, only the email to type. */
export const GoogleFreshSignIn: Story = {
  args: { check: "fresh-session" },
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    await expect(d.queryByLabelText("Password")).toBeNull();
    await expect(d.getByTestId("account-delete-fresh-note")).toHaveTextContent("no password is needed");
    const submit = d.getByRole("button", { name: "Delete everything" });
    const email = d.getByLabelText("Type your email to confirm");
    await userEvent.type(email, "someone-else@example.com");
    await expect(submit).toBeDisabled();
    await userEvent.clear(email);
    await userEvent.type(email, ` ${EMAIL} `);
    await expect(submit).toBeEnabled();
  },
};

/** Google sign-up, signed in long ago: sign in with Google again first; nothing to type, nothing to submit. */
export const GoogleSignInAgain: Story = {
  args: { check: "sign-in-again" },
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    await expect(d.getByTestId("account-delete-reauth-note")).toHaveTextContent("sign in with Google again first");
    await expect(d.getByRole("button", { name: "Sign in with Google again" })).toBeEnabled();
    await expect(d.queryByRole("button", { name: "Delete everything" })).toBeNull();
    await expect(d.queryByLabelText("Type your email to confirm")).toBeNull();
    await expect(d.queryByLabelText("Password")).toBeNull();
  },
};

/** The same, with Google sign-in turned off: no Google button, plain text. */
export const SignInAgainGoogleOff: Story = {
  args: { check: "sign-in-again", googleEnabled: false },
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    await expect(d.getByTestId("account-delete-reauth-note")).toHaveTextContent("sign out and sign in again first");
    await expect(d.queryByTestId("account-delete-reauth")).toBeNull();
    await expect(d.getByRole("button", { name: "Cancel" })).toBeEnabled();
  },
};

/** Back from Google with an error (?deleting=1&error=access_denied): the dialog opens by itself and says why. */
export const BackFromGoogleWithError: Story = {
  args: { check: "sign-in-again", openOnLoad: true, initialError: "Google sign-in was cancelled." },
  play: async ({ canvasElement }) => {
    const dialog = await within(canvasElement).findByRole("dialog", { name: "Delete your account?" });
    await expect(dialog).toHaveAttribute("open");
    await expect(within(dialog).getByTestId("account-delete-error")).toHaveTextContent("Google sign-in was cancelled.");
    await expect(within(dialog).getByRole("button", { name: "Sign in with Google again" })).toBeEnabled();
  },
};

/** The page thought the sign-in was fresh, the server says it is not any more: switch to "sign in again". */
export const ServerAsksToSignInAgain: Story = {
  args: { check: "fresh-session" },
  beforeEach: stubDelete(403, {
    type: "https://clipcart.dev/errors/reauth-required",
    title: "Sign in again to delete",
    status: 403,
    code: "REAUTH_REQUIRED",
    detail: REAUTH_REQUIRED_DETAIL,
    requestId: "req_story",
  }),
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    await userEvent.type(d.getByLabelText("Type your email to confirm"), EMAIL);
    await userEvent.click(d.getByRole("button", { name: "Delete everything" }));
    await waitFor(() => expect(d.getByTestId("account-delete-error")).toHaveTextContent("Nothing was deleted"));
    await expect(d.getByRole("button", { name: "Sign in with Google again" })).toBeEnabled();
    await expect(d.queryByRole("button", { name: "Delete everything" })).toBeNull();
    // No password was sent: a fresh sign-in is the re-check for this user.
    await expect(sent).toEqual([{ confirmEmail: EMAIL }]);
  },
};

/** A wrong password (server 403 INVALID_PASSWORD) shows the server's text and keeps the form. */
export const WrongPassword: Story = {
  beforeEach: stubDelete(403, {
    type: "https://clipcart.dev/errors/invalid-password",
    title: "Wrong password",
    status: 403,
    code: "INVALID_PASSWORD",
    detail: "That password is not right. Nothing was deleted.",
    requestId: "req_story",
  }),
  play: async ({ canvasElement }) => {
    const { d } = await openDialog(canvasElement);
    await userEvent.type(d.getByLabelText("Type your email to confirm"), EMAIL);
    await userEvent.type(d.getByLabelText("Password"), "not-my-password");
    await userEvent.click(d.getByRole("button", { name: "Delete everything" }));
    await waitFor(() => expect(d.getByTestId("account-delete-error")).toHaveTextContent("That password is not right"));
    await expect(d.getByLabelText("Password")).toBeInTheDocument();
    await expect(sent).toEqual([{ confirmEmail: EMAIL, password: "not-my-password" }]);
  },
};
