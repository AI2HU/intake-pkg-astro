# Changelog

## 0.5.0 (2026-12-28)

Needs the Intake API with `intake_agent_check` (migration `0019_intake_agent_check`).
Against an older API the drawer works as before, without check steps.

### Added

- "Comment vérifier" on requests waiting for validation: the agent's check steps as a
  numbered list, each with the page to open, what to do and what to expect, plus a
  notice when the change shows only once the site is published.
- Step links open pages of the site with the drawer left open (it reopens after a full
  page load). Links to other sites open in a new tab.
- "Voir l'élément" is disabled and reads "Élément introuvable" when its element cannot
  be found: on the current page, or in the HTML of the page it belongs to.
- `IntakeAgentCheck` and `IntakeAgentCheckStep` types, and `intake_agent_check` on
  `IntakeRead`.

### Changed

- "Voir l'élément" keeps the drawer open: the page dimming lifts while the element is
  framed, and the frame sits behind the drawer. An element on another page is framed
  after that page opens, still with the drawer open.
- "Voir sur la page" on a card keeps the drawer open too.

### Removed

- The validation popup beside the framed element ("Ça ne va pas" / "Valider" with the
  drawer closed). The card in the open drawer has the same buttons.
