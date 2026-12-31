/**
 * Appending to a task without a stale copy: what VaultDO.appendTaskSection
 * takes. The caller says what to change (a section, tags to set and drop), the
 * VaultDO applies it to the task as stored at the write.
 */
export interface TagPatch {
  add?: readonly string[];
  remove?: readonly string[];
  /** The one tag starting with `prefix`: replaces the others, unless `keepExisting` and there is one. */
  exclusive?: { prefix: string; tag: string; keepExisting?: boolean };
}

export interface TaskSectionAppend {
  id: string;
  /** Markdown appended to the body after a blank line. */
  section: string;
  tags?: TagPatch;
  /** Reopen the task when it is done at the write. */
  reopenIfDone?: boolean;
}

/** `existing` with the patch applied, order kept, no duplicates. */
export function patchTags(existing: readonly string[], patch: TagPatch): string[] {
  const { exclusive } = patch;
  const previous = exclusive && existing.find((t) => t.startsWith(exclusive.prefix));
  const tags = new Set(exclusive ? existing.filter((t) => !t.startsWith(exclusive.prefix)) : existing);
  for (const t of patch.remove ?? []) tags.delete(t);
  for (const t of patch.add ?? []) tags.add(t);
  if (exclusive) tags.add(exclusive.keepExisting && previous !== undefined ? previous : exclusive.tag);
  return [...tags];
}
