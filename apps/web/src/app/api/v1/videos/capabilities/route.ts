import { authed, json } from "@/server/http";
import { getVideoCapabilities } from "@/server/video-capabilities";

/**
 * What the video engine can make right now (V3): the intersection over the live video workers, or the placeholder's
 * full set when none is online. The animate form greys out the rest; POST /videos refuses it (422). Never cached by
 * the browser (the server memo already holds it for 15 s).
 */
export const GET = authed(async () => json(await getVideoCapabilities()));
