<script lang="ts">
	import { SITE_URL, SUPPORT_EMAIL } from "$lib/links";
	import cards from "$lib/og-cards.json";

	/**
	 * Per-page head tags, rendered exactly once by every prerendered page:
	 * title/description, canonical, robots, Open Graph, Twitter card, and a
	 * schema.org JSON-LD @graph (Organization, WebSite, the page itself with its
	 * share image and breadcrumb, plus any page-specific entities).
	 * Every page's share card comes from src/lib/og-cards.json (rendered by
	 * scripts/generate-og.mjs); a path with no card fails the build.
	 * check-build.mjs asserts the output on every page in build/.
	 */
	interface Props {
		title: string;
		description: string;
		/** Site-relative canonical path, e.g. "/" or "/docs". */
		path: string;
		type?: "website" | "article";
		/** The schema.org type of the page entity. */
		pageType?: "WebPage" | "ContactPage" | "AboutPage";
		/** ISO date (YYYY-MM-DD) the page content last changed, when it is versioned. */
		modified?: string;
		/** Extra schema.org entities appended to the page's JSON-LD @graph. */
		schema?: Record<string, unknown>[];
	}

	let {
		title,
		description,
		path,
		type = "website",
		pageType = "WebPage",
		modified,
		schema = [],
	}: Props = $props();

	const card = $derived.by(() => {
		const found = cards.find((c) => c.path === path);
		if (!found) {
			throw new Error(`Seo: no share card for "${path}" — add it to src/lib/og-cards.json and run scripts/generate-og.mjs`);
		}
		return found;
	});

	const url = $derived(path === "/" ? `${SITE_URL}/` : `${SITE_URL}${path}`);
	const image = $derived(`${SITE_URL}/${card.image}`);
	const imageAlt = $derived(
		card.eyebrow ? `Brainz ${card.eyebrow.toLowerCase()}: ${card.title}` : `Brainz — ${card.title}`,
	);

	const ORG_ID = `${SITE_URL}/#organization`;
	const SITE_ID = `${SITE_URL}/#website`;

	// `<` escaped so serialized JSON can never close the script tag early.
	const jsonLd = $derived(
		JSON.stringify({
			"@context": "https://schema.org",
			"@graph": [
				{
					"@type": "Organization",
					"@id": ORG_ID,
					name: "Brownmatter",
					legalName: "Plutocracy Pty Ltd",
					url: `${SITE_URL}/`,
					logo: {
						"@type": "ImageObject",
						"@id": `${SITE_URL}/#logo`,
						url: `${SITE_URL}/apple-touch-icon.png`,
						width: 180,
						height: 180,
						caption: "Brownmatter",
					},
					image: { "@id": `${SITE_URL}/#logo` },
					email: SUPPORT_EMAIL,
					contactPoint: {
						"@type": "ContactPoint",
						contactType: "customer support",
						email: SUPPORT_EMAIL,
						url: `${SITE_URL}/support`,
						availableLanguage: "en",
					},
				},
				{
					"@type": "WebSite",
					"@id": SITE_ID,
					name: "Brownmatter",
					url: `${SITE_URL}/`,
					inLanguage: "en",
					publisher: { "@id": ORG_ID },
				},
				{
					"@type": pageType,
					"@id": `${url}#webpage`,
					url,
					name: title,
					description,
					inLanguage: "en",
					isPartOf: { "@id": SITE_ID },
					publisher: { "@id": ORG_ID },
					primaryImageOfPage: { "@id": `${url}#primaryimage` },
					image: { "@id": `${url}#primaryimage` },
					...(modified ? { dateModified: modified } : {}),
					...(path === "/" ? {} : { breadcrumb: { "@id": `${url}#breadcrumb` } }),
				},
				{
					"@type": "ImageObject",
					"@id": `${url}#primaryimage`,
					url: image,
					contentUrl: image,
					width: 1200,
					height: 630,
					caption: imageAlt,
				},
				...(path === "/"
					? []
					: [
							{
								"@type": "BreadcrumbList",
								"@id": `${url}#breadcrumb`,
								itemListElement: [
									{ "@type": "ListItem", position: 1, name: "Home", item: `${SITE_URL}/` },
									{ "@type": "ListItem", position: 2, name: card.crumb, item: url },
								],
							},
						]),
				...schema,
			],
		}).replaceAll("<", "\\u003c"),
	);
</script>

<svelte:head>
	<title>{title}</title>
	<meta name="description" content={description} />
	<link rel="canonical" href={url} />
	<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
	<meta property="og:type" content={type} />
	<meta property="og:site_name" content="Brownmatter" />
	<meta property="og:locale" content="en_US" />
	<meta property="og:title" content={title} />
	<meta property="og:description" content={description} />
	<meta property="og:url" content={url} />
	<meta property="og:image" content={image} />
	<meta property="og:image:type" content="image/png" />
	<meta property="og:image:width" content="1200" />
	<meta property="og:image:height" content="630" />
	<meta property="og:image:alt" content={imageAlt} />
	{#if type === "article" && modified}
		<meta property="article:modified_time" content={modified} />
	{/if}
	<meta name="twitter:card" content="summary_large_image" />
	<meta name="twitter:title" content={title} />
	<meta name="twitter:description" content={description} />
	<meta name="twitter:image" content={image} />
	<meta name="twitter:image:alt" content={imageAlt} />
	{@html `<script type="application/ld+json">${jsonLd}<` + `/script>`}
</svelte:head>
