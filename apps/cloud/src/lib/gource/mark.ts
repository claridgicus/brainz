// The Brainz mark as an SVG string, for drawing on the Gource canvas.
// Keep in sync with $lib/components/Mark.svelte.
export const MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="60" height="60"><path fill="#F58EA8" d="M32 20A13 13 0 0 1 54 13A13 13 0 0 1 76 20A12 12 0 0 1 91 33A10.2 10.2 0 0 0 76 46A6.1 6.1 0 0 0 76 58A7.7 7.7 0 0 0 88 67A14 14 0 0 1 68 86A13 13 0 0 1 44 88A13 13 0 0 1 22 80A13 13 0 0 1 10 60A12 12 0 0 1 12 38A15 15 0 0 1 32 20Z"/><g fill="none" stroke="#C24D6F" stroke-width="7" stroke-linecap="round"><path d="M55 14C50 24 57 32 49 44"/><path d="M22 42C33 35 31 52 42 47"/><path d="M33 69C44 62 42 77 55 71"/></g><circle fill="#A4C93F" cx="92" cy="48" r="3.4"/><circle fill="#A4C93F" cx="96" cy="59" r="2.4"/></svg>`;

export const MARK_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(MARK_SVG)}`;
