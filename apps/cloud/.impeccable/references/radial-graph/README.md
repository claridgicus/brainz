# Radial graph reference mocks

Static mocks for [[radial-graph-vault-centred-layout-with-domain-sectors-and-a-radial-force-toggle]]
(brainz task), per decision-brand-direction-autopsy-plate: James chose the
vault-centred radial layout with **domain sectors** (`radial-ws-sector-light.png`,
`radial-hero-sector.png`); the ring-guide variants are the alternative he did not pick.

`radial.html` renders them from `graph.json` (the seeded demo vault, 38 concepts):
vault root at the centre, domains on ring 1, then hop distance; subtree angle
proportional to leaf count; tree edges as radial curves, cross links as faint
chords; the selection's path to the vault in pink. Open it with file access
allowed (it fetches `graph.json`). Styling is the shipped Autopsy Plate system
(DESIGN.md at the repo root).
