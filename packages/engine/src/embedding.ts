/**
 * What gets embedded, and with which model: the local vault and Brainz Cloud
 * use one recipe, so the same concept gets the same vector in both.
 */

/** The Workers AI embedding model (768 dimensions). */
export const WORKERS_AI_EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

/** The text a concept is embedded as: its title and body, nothing else. */
export function embeddingText(c: { title: string; body: string }): string {
  return `${c.title}\n\n${c.body}`;
}
