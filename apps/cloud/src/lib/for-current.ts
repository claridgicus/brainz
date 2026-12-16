/**
 * Run `load` for `key` and return its result only if `key` is still current when
 * it settles (null otherwise): a slow refresh for one vault must not land on the
 * page after the user moved to another (SPEC-CLOUD "Gource mode").
 */
export async function forCurrent<T>(key: string, current: () => string, load: () => Promise<T>): Promise<T | null> {
	const result = await load();
	return current() === key ? result : null;
}
