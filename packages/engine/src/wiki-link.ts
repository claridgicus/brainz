/**
 * The wiki-link grammar: `[[id]]` and `[[id|label]]` (an empty label counts as
 * none). One pattern for the edges (extractWikiLinks) and for what a reader
 * sees (markdown.ts), so a link on screen is always an edge in the graph.
 * Group 1 is the id, group 2 the label.
 */
export const WIKI_LINK_PATTERN = String.raw`\[\[([^[\]|]+)(?:\|([^[\]]*))?\]\]`;
