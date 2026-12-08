# Runbook: turn on "Continue with Google"

The code is already in the app and does nothing until two values exist: `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET`. With neither set there is no Google button, `/connect-google` is a 404, sign-in/social
and link-social answer 404, and the Google callback only redirects to an error page. Setting only one of them
is a mistake the app refuses (dev will not boot, `next build` fails and names the missing key).

Time: about 10 minutes. Cost: free (basic scopes need no Google review).

The two addresses ClipCart runs on:

| Where | Address | Redirect URI to register |
|---|---|---|
| Laptop | `http://localhost:3000` | `http://localhost:3000/api/auth/callback/google` |
| Vercel production | `https://clipcart-murex.vercel.app` | `https://clipcart-murex.vercel.app/api/auth/callback/google` |

## 1. Create a Google Cloud project

1. Open https://console.cloud.google.com and sign in with your own Google account.
2. Click the project picker (top left, next to "Google Cloud") → **New project**.
3. Name: `ClipCart`. Leave the organisation as "No organisation" → **Create**.
4. When it is ready, select the `ClipCart` project in the picker. Check the picker shows `ClipCart` before
   every step below.

## 2. Consent screen ("Google Auth Platform")

1. In the top search bar type `OAuth consent` and open **Google Auth Platform** (older consoles call it
   "OAuth consent screen").
2. Click **Get started**.
3. App information: App name `ClipCart`, User support email: your Gmail → **Next**.
4. Audience: **External** → **Next**.
5. Contact information: your Gmail → **Next**.
6. Tick the agreement → **Continue** → **Create**.

## 3. Branding

1. Left menu → **Branding**.
2. Application home page: `https://clipcart-murex.vercel.app`.
3. Authorised domains → **Add domain** → `clipcart-murex.vercel.app` (only if the page asks for one).
4. **Skip the logo.** Uploading a logo sends the app to Google's brand review, which can take weeks.
5. **Save**.

## 4. Data access (scopes)

1. Left menu → **Data access**.
2. You need nothing beyond the defaults. If you click **Add or remove scopes**, tick only:
   `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile`.
3. These are "non-sensitive", so there is no verification. Do **not** add any other scope.
4. **Save**.

## 5. Test users

While the app is in "Testing" mode, only listed people can sign in with Google. Everyone else sees
"Access blocked: ClipCart has not completed the Google verification process".

1. Left menu → **Audience** → **Test users** → **Add users**.
2. Add your own Gmail and the Gmail of anyone you will demo to (up to 100) → **Save**.

(Step 10 removes this limit.)

## 6. Create the OAuth client

1. Left menu → **Clients** → **Create client**.
2. Application type: **Web application**. Name: `ClipCart web`.
3. **Authorised JavaScript origins** → **Add URI** twice:
   - `http://localhost:3000`
   - `https://clipcart-murex.vercel.app`
4. **Authorised redirect URIs** → **Add URI** twice:
   - `http://localhost:3000/api/auth/callback/google`
   - `https://clipcart-murex.vercel.app/api/auth/callback/google`

   Type them exactly: `http` (not https) for localhost, no trailing slash, no `www`, and `localhost`, not
   `127.0.0.1`.
5. **Create**.
6. A box shows the **Client ID** (ends in `.apps.googleusercontent.com`) and the **Client secret** (starts
   with `GOCSPX-`). Copy both now, or click **Download JSON**. Put them in your password manager.
   Never paste them into a chat, an issue, a commit or a screenshot.

   If you lose the secret: Clients → `ClipCart web` → **Add secret**, then delete the old one.

## 7. Turn it on on the laptop

1. Open the repo-root `.env.local` (the one next to `.env.example`) and fill the two lines:

   ```
   GOOGLE_CLIENT_ID=123456789012-abc...apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=GOCSPX-...
   ```

   Both lines, no quotes, no spaces. Keep `BETTER_AUTH_URL=http://localhost:3000`.
2. Stop and restart `pnpm dev` (env values are read at start).
3. Open **http://localhost:3000/sign-in** (not 127.0.0.1). You should see **Continue with Google** above
   the email form. After the first page load the terminal prints
   `[auth] Google sign-in is on. Redirect URI to register in Google Cloud: http://localhost:3000/api/auth/callback/google`.
   That URI must match step 6 exactly.

## 8. Turn it on on Vercel (production only)

1. Vercel → the ClipCart project → **Settings** → **Environment Variables**.
2. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`:
   - Environment: **Production** only. Preview deployments get random URLs that are not registered in step 6,
     so Google would refuse them; leaving Preview without Google keeps the button hidden there.
   - Tick **Sensitive**.
3. On the same page check `BETTER_AUTH_URL` (Production) is exactly `https://clipcart-murex.vercel.app`
   (https, no trailing slash). The redirect URI is built from it.
4. **Deployments** → the latest Production deployment → **⋯** → **Redeploy**. Env changes only apply to a
   new deployment.

## 9. Check it works

1. **New person**: in a private window open `/sign-in` → Continue with Google → pick a test-user account →
   you land on `/create`, signed in.
2. **Someone who already has a ClipCart password on the same Gmail**:
   - Continue with Google → you come back to `/sign-in` with "This email already has a ClipCart password.
     Sign in with it below and we'll connect Google next."
   - Type the password → the button says **Sign in and connect Google** → Google asks you to confirm →
     you land on `/connect-google` with "Google is connected".
   - Sign out, then Continue with Google: it now opens the same account.
3. **From inside the app**: the account card in the sidebar (bottom left) has a **Google sign-in** link
   (a key icon in the mobile header). It opens `/connect-google`, which shows whether Google is connected
   and has a **Connect Google** button.

Why linking needs the password first: if Google could join any account with the same email, someone could
register `your@gmail.com` with a password before you do, and your later Google sign-ins (and your face
photos) would land in their account. So Google joins a password account only after the password is
entered and Google confirms the same, verified email.

## 10. Let everyone sign in (publish the app)

1. Google Auth Platform → **Audience** → **Publish app** → **Confirm**.
2. With only the basic scopes there is no review. Until you publish, only the step 5 test users can sign in.

## 11. Troubleshooting

| What you see | Cause and fix |
|---|---|
| Google page: `Error 400: redirect_uri_mismatch` | The URI in step 6 does not exactly match. Compare with the line the dev server prints (laptop) or with `BETTER_AUTH_URL` + `/api/auth/callback/google` (Vercel). Google can take a few minutes, sometimes hours, to apply changes. |
| Back on ClipCart: "That Google sign-in expired or was started in another tab" | You opened the app on `127.0.0.1` or a preview URL, or waited more than 10 minutes on Google's page. Use `http://localhost:3000` or the production URL and try again. |
| "Access blocked: ClipCart has not completed the Google verification process" | The account is not a test user and the app is not published. Step 5 or step 10. |
| No Google button | One or both values missing on that environment, or the server was not restarted / redeployed. Preview deployments never show it (by design). |
| `next build` fails with "Google sign-in env is half set or malformed: GOOGLE_CLIENT_SECRET" | Only one value is set (or the id does not end in `.apps.googleusercontent.com`). Set the missing one, or remove both. |
| Dev refuses to start: "ClipCart env is invalid or missing: GOOGLE_CLIENT_ID" | Same as above, on the laptop. |
| "That Google account uses a different email" on `/connect-google` | Pick the Google account whose email is the ClipCart account's email (the page shows it). |
| "Google could not be connected. Use a Google account with the same, verified email" | Google says that email is not verified, or the session expired mid-way. Sign in again and retry. |

## 12. Turning it off (rollback)

Remove both values (laptop: empty the two lines and restart; Vercel: delete both and redeploy). Password users
are not affected. People who only ever signed in with Google cannot sign in until it is back on (they have
no password); nothing is deleted, their accounts and photos stay.

## For developers

- Code: `apps/web/src/server/google-auth.ts` (provider and linking rule), `src/lib/oauth-errors.ts`
  (error text), `src/components/google-button.tsx`, `src/app/(app)/connect-google/page.tsx`,
  `src/app/oauth-error/route.ts`.
- Tests, none of which call Google:
  - `pnpm --filter web test:google`: node tests that run Better Auth's real callback in memory with a fake
    token endpoint (`node-tests/`).
  - `pnpm --filter web test:e2e` includes `e2e/api/auth-google.spec.ts` (works with Google on or off).
  - `pnpm --filter web test:e2e:google`: browser tests with fake keys on their own server (port 3102, build
    dir `.next-e2e-google`; override the port with `E2E_GOOGLE_PORT`).
