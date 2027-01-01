import { MCP_TOOLS } from "@brainz/contracts";

// The tools table comes from the registry both servers register from. Loaded
// on the server so the prerendered page carries the text and no schema code.
export const load = () => ({
	tools: MCP_TOOLS.map(({ name, title, description }) => ({ name, title, description })),
});
