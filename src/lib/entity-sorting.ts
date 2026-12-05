/**
 * Limits shared by the server and the page for sorting a crowded name
 * (td-7e04c0, docs/2026-12-04-entity-sorting-plan.md).
 */

/** Most days one bulk move or removal acts on. */
export const MAX_BULK_DAYS = 500;

/** Longest display name (same limit as rename). */
export const MAX_DISPLAY_NAME_LENGTH = 100;
