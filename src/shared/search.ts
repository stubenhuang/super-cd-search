/**
 * Limit shared by the desktop renderer and the main-process orchestrator.
 * Keeping it in one module prevents the two sides from drifting apart.
 */

/** Maximum catalog numbers accepted for one batch search. */
export const MAX_SEARCH_INPUT_CATALOGS = 50
