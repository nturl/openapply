/**
 * The marker for an answer only the user can write. Fill refuses a pack while any answer carries it.
 * Packs saved by older versions put a name in the brackets, so any short "TODO (<who>)" counts as the marker.
 */
export const TODO_MARK = "TODO (you)";
export const TODO_RE = /\btodo \([^)\n]{1,40}\)/i;
