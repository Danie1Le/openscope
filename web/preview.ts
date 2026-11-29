/** Where `vite preview` serves the built page: the end-to-end test opens it there. */
export const PREVIEW_HOST = "127.0.0.1";
export const PREVIEW_PORT = 4173;
/** The preview page's origin, which the engine must allow (`--ws-origin`). */
export const PREVIEW_ORIGIN = `http://${PREVIEW_HOST}:${String(PREVIEW_PORT)}`;
