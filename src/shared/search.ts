/**
 * Limits shared by the desktop renderer, the main-process orchestrator and the
 * LAN (phone) search bridge. Keeping them in one module prevents the three
 * processes from drifting apart when the cap changes.
 */

/** Maximum catalog numbers accepted for one batch search (desktop and phone). */
export const MAX_SEARCH_INPUT_CATALOGS = 50

/**
 * Character cap for the whole search-box text pushed from the phone.
 * 50 catalog numbers of 32 characters plus separators fit in ~1800 chars,
 * so 2048 leaves headroom for long numbers and CRLF line endings.
 */
export const MAX_LAN_SEARCH_INPUT_CHARS = 2048

/**
 * Byte cap for LAN JSON request bodies (all POST routes). Must exceed the
 * JSON-escaped form of MAX_LAN_SEARCH_INPUT_CHARS characters: 2048 fully
 * escaped ASCII chars are ~4.1 KB, 2048 CJK chars are ~6.2 KB, so 8 KB is safe.
 */
export const MAX_LAN_JSON_BODY_BYTES = 8 * 1024
