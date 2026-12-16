/**
 * A vault's graph: from the dashboard into the seeded vault, the radial graph
 * (and a look at the Force toggle; the toolbar reads Gource / Radial / Force), a search for the lead scoring spec, its details and links, a
 * hop along one of them, and the vault's task board.
 */
import type { Context } from "../manifest.js";
import type { Take } from "../take.js";
import { DEMO_VAULT } from "../tenant.js";

export const dashboardGraph = async (take: Take, _context: Context): Promise<void> => {
  await take.enter("/dashboard");
  await take.begin();
  await take.pause(1400);

  await take.click(`a.vault-link[href="/v/${DEMO_VAULT.slug}"]`);
  await take.waitFor('svg[aria-label="Concept graph"]');
  // The radial layout: the vault at the centre, each domain's tinted sector.
  await take.pause(2000);
  await take.reveal(1200);
  // Force stays a toggle: its layout settles on screen, then back to Radial.
  await take.click('[data-testid="layout-toggle"] button:nth-child(3)');
  await take.pause(2600);
  await take.click('[data-testid="layout-toggle"] button:nth-child(2)');
  await take.pause(1200);

  await take.type('input[aria-label="Search concepts"]', "lead scoring");
  await take.click(take.page.locator('.results [role="option"]', { hasText: "lead scoring model v2" }));
  const panel = take.page.locator('aside[aria-label="Concept details"]');
  await take.waitFor(panel.getByText("Spec: lead scoring model v2").first());
  await take.pause(1800);
  // Its path to the vault (the pink trace in the graph), then its links.
  await take.scrollTo(panel.locator(".vault-path"));
  await take.pause(1200);
  await take.scrollTo(panel.locator(".edges"));
  await take.pause(900);
  await take.reveal(1400);

  await take.click(panel.locator(".edges button.edge-target").first());
  await take.pause(2200);
  await take.reveal(1400);

  await take.click(`a[href="/v/${DEMO_VAULT.slug}/board"]`);
  await take.waitFor('[role="group"][aria-label="Group by"]');
  await take.reveal(2600);
};
