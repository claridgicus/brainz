// node --test: titles with quotes, braces, backticks and markup survive the
// hero generator's escaping — Svelte parses them as literal text/attributes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "svelte/compiler";
import { svelteAttr, svelteText } from "./svelte-escape.mjs";

const NASTY = 'Lead "Scoring" {region} `x` <b>&amp; it\'s';

test("a nasty title is literal text and a literal attribute after escaping", () => {
	const src = `<svg aria-label="Selected: ${svelteAttr(NASTY)}"><text>${svelteText(NASTY)}</text></svg>`;
	const ast = parse(src, { modern: true });
	const svg = ast.fragment.nodes[0];
	assert.equal(svg.type, "RegularElement");
	const attr = svg.attributes.find((a) => a.name === "aria-label");
	assert.equal(attr.value.length, 1, "attribute value is one text chunk (no expression)");
	assert.equal(attr.value[0].type, "Text");
	assert.equal(attr.value[0].data, `Selected: ${NASTY}`);
	const text = svg.fragment.nodes[0].fragment.nodes;
	assert.equal(text.length, 1, "text content is one chunk (no expression)");
	assert.equal(text[0].type, "Text");
	assert.equal(text[0].data, NASTY);
});

test("unescaped, the same title breaks or changes the component (the bug this guards)", () => {
	assert.throws(() => parse(`<svg aria-label="${NASTY}"></svg>`, { modern: true }));
	const ast = parse(`<text>Data {region}</text>`, { modern: true });
	assert.ok(ast.fragment.nodes[0].fragment.nodes.some((n) => n.type === "ExpressionTag"));
});
