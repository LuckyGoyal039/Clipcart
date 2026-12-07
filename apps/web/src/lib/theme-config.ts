/**
 * Light / dark theme settings shared by the server layout and the client toggle.
 * Light is the default for everyone; the OS setting is ignored on purpose.
 *
 * The choice lives in localStorage and in a cookie with the same name. The cookie lets the server
 * render <html class="dark"> straight away; the inline script below runs in <head> before first
 * paint and applies localStorage, so there is never a flash of the wrong theme.
 */
export type Theme = "light" | "dark";
export const THEME_KEY = "clipcart-theme";
export const DEFAULT_THEME: Theme = "light";

export const parseTheme = (v: string | null | undefined): Theme | null => (v === "light" || v === "dark" ? v : null);

/** Runs in <head> before paint. Kept tiny and dependency-free; it must never throw. */
export const themeInitScript = `(function(){try{var k=${JSON.stringify(THEME_KEY)},t=null;try{t=localStorage.getItem(k)}catch(e){}if(t!=="light"&&t!=="dark"){var m=document.cookie.match(/(?:^|; )${THEME_KEY}=(light|dark)/);t=m?m[1]:${JSON.stringify(DEFAULT_THEME)}}document.documentElement.classList.toggle("dark",t==="dark")}catch(e){}})();`;
