# Changelog

All notable changes to KNOBE Lens are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/), and the project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Verification follows three protocol rulings as `lens.py` implements them in
  [KnobeOne/knobe-protocol PR #52](https://github.com/KnobeOne/knobe-protocol/pull/52),
  which is not merged yet:
  - **E13.** The frontmatter's `spec_version` may be written with a quoted key.
    Only spaces and tabs count as whitespace on that line, and the first line
    with a value that is not empty is the declaration. A frontmatter that
    declares none is reported as "YAML frontmatter does not declare
    spec_version (spec §3.1)"; the earlier wording was Lens's own.
  - **E14.** A leading byte-order mark and trailing carriage returns on the
    `---` lines no longer stop the body from being found, so such a note with an
    unchanged body now reports body verified **yes**.
  - **E15.** A note saved with CRLF line endings throughout verifies. A payload
    block written with CRLF inside a note whose own marker line ends in LF is
    ordinary text. A note whose lines end in a doubled carriage return
    (`\r\r\n`) is now **unreadable**, as it is in `lens.py`; Lens used to
    accept it.
- The test oracle `test/lens.py` is the copy in that pull request (`249b1a9`).
  The parity battery has 193 files, 37 of them new cases for the three rulings,
  and Lens no longer differs from `lens.py` on any of them except the nesting
  depth case.
- **Seal current note as KNOBE**, **Save with KNOBE details…** and the
  dashboard's re-seal button no longer replace a seal that Lens cannot
  read. A new seal carries the old one's lineage, attribution and extension
  fields over, and an unreadable seal has none to give, so they were lost
  without a word. Lens now leaves the note as it is and says "Not re-sealed:
  KNOBE Lens can't read this note's seal. To seal the note afresh, remove the
  old payload block first."
- Sealing refuses a title, summary or other sealed detail that holds a
  character this version of Obsidian does not recognize (an unassigned Unicode
  code point). Verifiers with a newer Unicode version could compute a different
  hash for it. This is the check the protocol's `knobe-core.js` makes when it
  seals. The note's body may still hold such a character, unless **Embed body
  snapshot (self-contained restore)** is on, because that puts a copy of the
  body among the sealed details. Lens names the character it found. For
  U+0378, for example, it says: "Not sealed: the details contain U+0378, a
  character this version of Obsidian does not recognize, so verifiers could
  disagree about the seal. Remove it, or update Obsidian."

### Fixed

- Verifying and sealing no longer slow down on long runs of spaces, line breaks
  or carriage returns, or on many BEGIN marker lines with no END marker. An
  81 KB note could take 5 seconds to verify, and a 200 KB note 26 seconds to
  prepare for re-sealing.
- A KNOBE.AI 0.1 note with many unclosed `<script` tags no longer slows
  verification: a 140 KB note took 1.5 seconds.
- A payload holding an array of about 130,000 numbers or more no longer makes
  verification throw, which left the note out of the dashboard. It is now
  reported as `lens.py` reports it.

## [0.11.7] - 2026-11-15

### Changed

- A note in the KNOBE.AI 0.1 HTML format no longer shows as **verified** with
  conformance **valid**. Its hash covers only the fields the file chooses to
  list, and its field join is not prefix-free, so it is not a KNOBE v1 result.
  Lens now labels it **Not KNOBE v1**, with conformance **not assessed**, and
  says whether the file's own hash matches the fields it lists. The same label
  applies when the hash doesn't match or can't be checked. Status bar, Verify
  notice and verification reports use the same wording.
- These notes are listed in their own **Not KNOBE v1** section and kept out of
  Recognition, portfolios (including filing and moving), the knowledge world,
  lineage, trust verdicts and last-verified snapshots. A copy already sitting
  in a portfolio folder no longer appears in that portfolio's lane. Their
  verification reports drop the "verified seal" footer and never show a local
  trust verdict.

### Security

- A KNOBE.AI 0.1 file that lists one large field thousands of times could
  make Lens build a string of hundreds of megabytes to hash, or fail and drop
  the file from the scan. The joined fields are now capped at the 1,000,000
  characters a verifiable file can hold, and the file says its hash could not
  be checked.

## [0.11.6] - 2026-11-11

### Added

- Use **Remove from Recognition** on a verified card to hide it from the board
  while keeping the note at its current vault path.

### Security

- A failed (tampered) or edited object can no longer be filed in a portfolio on
  a trusted verdict alone. Since 0.9.0, the detail pane's **Trust** button
  recorded a verdict with no warning, and that verdict unlocked **Move to
  portfolio** for any object, so a broken seal could be filed in two clicks.
  Filing one object from the board now follows the same rule as bulk filing:
  the seal must verify, and the user must have trusted it. An object already in
  a portfolio can still move to another portfolio.
- **Trust** on a failed or edited object shows the "Check the payload before
  trusting" warning again. Its first button, **Review payload**, opens the
  decoded payload instead of recording anything. Its confirm button now reads
  **Trust anyway** and says that trusting records a local verdict only: the
  object can't be filed until its seal verifies. Since 0.9.0 the warning had
  been reachable only from verified objects, which never get one.
- **Move to portfolio** re-checks the object just before filing it, as bulk
  filing does. If the note changed on disk since the board was last checked,
  even in a way that keeps its payload hash, it is not filed, and Lens asks you
  to review it again.

### Fixed

- Bulk filing clears moved cards from Recognition and updates the destination
  portfolio before the vault rescan finishes. Failed moves stay selected.
- The board summary no longer hides a filed object whose seal is broken: after
  the filed count it names them, for example "3 filed (1 failed)". It used to
  count only unfiled objects, so filing a failed object dropped it from
  "failed".
- A failed object you have trusted now says on its card why it still can't be
  filed: "Trusted locally, but the seal is broken — it can't be filed until its
  seal verifies."

### Accessibility

- The trust warning is a named dialog (`role="dialog"`, `aria-modal`, labelled
  by its title and described by the warning), so screen readers read the
  warning when focus lands on **Review payload** (WCAG 2.1 SC 4.1.2).
- **Trust**, **Reject** and **Clear verdict** in the detail pane keep focus in
  the pane and announce the result, including when it repeats the previous
  message. Reject and Clear verdict used to drop focus and say nothing.
- When **Move to portfolio** refuses a move, the reason is announced as well as
  shown in a notice, and focus returns to the object's card.
- The accessible name of **Review Before Verifying** now starts with its
  visible label, so voice control can activate it by what it says (SC 2.5.3).

## [0.11.5] - 2026-11-11

### Added

- Select multiple verified cards on the Recognition board and move them to a
  portfolio in one operation. Confirm before recording any new local trust
  verdicts. Notes that change during filing must be reviewed again. Filed cards
  appear in the selected portfolio even when it is outside the scan folder.

## [0.11.4] - 2026-11-10

### Fixed

- Show adaptation lineage as readable relationships with full note titles.
  Select a title to open note details, or expand the diagram when you need it.

## [0.11.3] - 2026-11-10

### Fixed

- Keep dashboard activation compatible with Obsidian 1.5.1 and use the globe's
  owning window for animation and focus in pop-outs.
- Add searchable settings on Obsidian 1.13 and later, while keeping the settings
  tab available on earlier supported versions.
- Resolve the Obsidian source and CSS lint findings without changing sealing
  or verification behavior. Rebind any custom hotkey for **Open KNOBE Lens
  dashboard**, whose command ID has changed.

## [0.11.2] - 2026-11-10

### Fixed

- The manifest now asks for Obsidian 1.5.1 or newer instead of 1.4.0. Five dialogs
  (new portfolio folder, insert an example, protocol reference, save with KNOBE, and
  the trust check) set their title with `Modal.setTitle`, which Obsidian added in
  1.5.1, so on 1.4.x and 1.5.0 they threw an error as they opened and came up without
  their content. `versions.json` now says
  1.5.1 for every release since 0.3.0, the first to use it, so Obsidian 1.4.x is
  offered 0.2.0 instead of a release that breaks there.

### Added

- `test/manifest.test.ts` checks the manifest against Obsidian's manifest reference
  (docs.obsidian.md/Reference/Manifest): the required fields and their types, the id
  and name rules, x.y.z versions that `package.json` and `versions.json` agree with,
  a `minAppVersion` no older than the newest Obsidian API the code calls, and
  `isDesktopOnly: false` only while no source file loads a Node.js or Electron module.

## [0.11.1] - 2026-11-08

### Changed

- The plugin is now named **KNOBE Lens (KnobeDev)**, and its manifest author is
  KnobeDev (github.com/KnobeDev) instead of "KNOBE Protocol" / knobe.org. This keeps it
  from being taken for the steward's browser Lens at knobe.org/lens
  (KnobeOne/knobe-protocol#17). The plugin id is still `knobe-lens`, so existing
  installs, settings and saved state carry over. Verification reports now say they were
  generated by KNOBE Lens (KnobeDev).
- The conformance tests now lock all 33 vectors at KnobeOne/knobe-protocol 8d664d3
  (9 core, 17 adversarial, 7 interpretation), including `body_verified` for the core set.

### Security

- The verification report note no longer lets payload text change its structure.
  A crafted `payload_hash` such as ``x` |`` followed by a forged `| Match | ✅ yes |`
  row and a remote image could close the code span and table, forge the row and
  embed the image. Only a 64-character hex hash now goes in a code span; every
  payload-derived value is escaped (all ASCII punctuation, `%` as an entity so no
  `%%comment%%` can hide the rest) and made visible with `safe()`.
- Bidi overrides and isolates (U+202A-202E, U+2066-2069), U+2028/2029, C0/C1
  controls and unpaired surrogates in titles, vocabulary values, stored hashes,
  parent hashes and reasons are shown as `\uXXXX` / `\xHH` escapes in the
  dashboard, globe, lineage and report, as the reference verifier's `safe()` does.

### Fixed

- Verification now matches the reference verifier, lens.py at KnobeOne/knobe-protocol
  6132595 (PR #11, PR #12, ERRATA E12), on every published vector and on a 156-file
  hostile battery, including reason and issue text (test/lens-parity.test.ts):
  - an unpaired surrogate (`\ud800`) is unreadable, not failed;
  - a float that overflows to infinity (`1e400`, also as `payload_hash`) is
    unreadable, not hashed as `Infinity`;
  - only ASCII space, tab, CR and LF may wrap a block: NBSP, NEL, VT, FF and
    U+001C-001F make it unreadable;
  - bare numbers hash as Python prints them (`1.0`, integers past 2^53 keep every
    digit), body normalization strips Python's whitespace set, a BOM inside the
    payload is unreadable, a `body_hash` with the block at byte 0 is unreadable,
    a `null` spec_version is treated as absent, and a duplicate key is reported
    when its object closes, as `json.loads` does;
  - an object-valued `spec_version` no longer throws (the note was dropped from
    the dashboard); `created_date` years 1-99 are real dates.
- The test oracle `test/lens.py` is upstream 6132595 (was c7ada1f). The parity
  fixture was generated with the pending upstream display-escaping fix to
  lens.py's `safe()` applied; two of its 156 cases depend on that fix.

## [0.11.0] - 2026-11-03

### Added

- **Automatic verification**, on by default: sealed notes are verified on
  startup and after creation, edits, and moves, even while the dashboard is
  closed. It only records intact snapshots for later comparison; it never
  grants trust or writes to notes. A dashboard toggle pauses it in favour of
  an explicit Rescan.
- **Scan folder**: limit the dashboard and automatic verification to one
  folder and its subfolders. The choice follows the folder if it is renamed
  or moved.
- **Create portfolio** button: create an empty portfolio folder without first
  selecting a document.

### Changed

- Unreadable files and HTML envelopes now report body verification as
  `omitted` rather than an empty value (spec §7; ERRATA E11 accepts either).
- The multiple-payload-block warning names the block evaluated, e.g.
  "evaluated block 2 of 2".

### Fixed

- World globe: coalesced ResizeObserver callbacks to one resize per animation frame and skipped no-op resizes. Writing `canvas.width/height` inside the observer callback could re-trigger the observer; during a pane-close collapse animation this became a resize storm (continuous canvas backing-store reallocation) that could wedge the GPU/compositor on Linux.
- The new-portfolio dialog disables its Create button while working and
  returns focus to the button that opened it.

## [0.10.4] - 2026-11-03

### Changed

- **Conformance now locked to the protocol's published rulings.** A new
  drift guard runs Lens against the upstream interpretation vectors that pin
  the ERRATA rulings (E2, E5–E9), including the exact issue text for a
  frontmatter/payload `spec_version` mismatch and a missing `attribution`.
  Lens already agreed with the reference verifier on all 25 published
  vectors; this keeps it that way when a ruling is added or revised.
- Refreshed the bundled reference copy of `lens.py` to upstream.

## [0.10.3] - 2026-07-06

### Fixed

- **Frontmatter edits are honored on re-seal again.** After 0.10.2's
  preserve-all-context change, a plain re-seal (auto-reseal on save, *Seal
  current note*, promote, restore) let the last-sealed payload override the
  note's frontmatter, so editing a sealed note's `title` / `summary` /
  `license` / `content_type` in frontmatter was silently ignored. Re-seal
  precedence is now, low → high: settings/frontmatter defaults, the last-sealed
  payload, **explicit frontmatter edits to those descriptive fields**, then a
  deliberate caller action. `created_date` stays stable, `quarantine_status`
  stays promotion-safe (a stale frontmatter value never reverts a promotion),
  and all opaque/extension/attribution context is still carried through. A
  typo'd `content_type` in frontmatter is ignored rather than overwriting the
  sealed value.
- **Privacy guard hardened.** `privacy_level` is not frontmatter-editable on
  re-seal (change it deliberately via the save prompt), so a stale or typo'd
  frontmatter value can never relax a sealed `restricted` posture. The
  body-embed guard now fails closed: it embeds a self-contained snapshot only
  for recognized non-restricted levels, so an unrecognized privacy value never
  causes restricted content to be double-embedded.

### Changed

- Extracted the native-save hook (`src/save-hook.ts`) and the re-seal
  field-carry / precedence logic (`carriedFields`, `resolveSealFields` in
  `src/seal.ts`) out of `main.ts` into pure, unit-tested modules — no behavior
  change beyond the fix above. The save hook now also guards against an
  `afterSave` error ever breaking the native save it wraps.

### Tests

- Added `test/save-hook.test.ts`, `test/carried-fields.test.ts`, and
  `test/resolve-fields.test.ts` covering the save-command wrap and
  identity-checked restore (won't strip a later plugin's wrapper), the
  carry-forward rules (intact carries opaque/extension fields; no-seal /
  failed / unreadable carry nothing — never launders a tampered payload), the
  re-seal precedence (frontmatter edits win for descriptive fields;
  `created_date` / `quarantine_status` / `privacy_level` stay carried), the
  fail-closed body-embed guard, and the frontmatter enum validation. Suite:
  160 → 187.

## [0.10.2] - 2026-07-06

### Fixed

- Reject payloads declaring unsupported `spec_version` values instead of
  verifying them under guessed v1 semantics.
- Preserve all intact protocol context, attribution metadata, and opaque
  extension fields when resealing; computed hash and snapshot fields remain
  sealer-managed.
- Escape control characters and Markdown syntax from untrusted payload data in
  generated verification reports.
- Require the canonical nine-vector and ten-vector adversarial suites in pull
  request and release CI.
- Report frontmatter without its required `spec_version` as nonconforming and
  emit protocol-shaped `parents[].relationship` lineage receipts.

## [0.10.1] - 2026-07-06

### Fixed

- **Save Prompt Hook:** Deferred native save command wrapping to `onLayoutReady` to fix a silent failure where the save details prompt would not trigger on Ctrl/Cmd+S saving.
- **Cryptographic Hashing Consistency:** Computation of `body_hash` now uses `trimmedBody` to match the exact snapshot output and conform to downstream restore protocols.
- **Race Condition & Lifecycle Guards:** Added checks for deleted/moved files during auto-reseal, guarded workspace leaf opening against null/undefined references, and implemented `mounted` lifecycle guards for dashboard refreshes.
- **Lineage Edge Deduplication:** Deduplicated graph edges and rejected invalid empty parent nodes during lineage build operations.
- **Settings UX & Async Error Recovery:** Standardized async error catching inside modals and added visual verification styling to the settings input.

## [0.10.0] - 2026-07-04

### Added

- **Save with KNOBE (Ctrl/Cmd+S).** Saving a Markdown note now opens a
  details prompt — prefilled from your sealing defaults, the note's
  frontmatter, or its existing seal — with every field editable before the
  seal is written into the document: title, summary, author, contribution,
  license, content type, privacy level, quarantine status, and a new
  **instruction set**. Skip saves without sealing; a "Save behavior" toggle
  (on by default) disables the prompt entirely. Also available from the
  command palette as **Save with KNOBE details…**.
- **Instruction set (`instructions`).** A plain-language, advisory-by-protocol
  instruction set for AI/readers can now be sealed into the payload. A new
  "Default instruction set" setting prefills the save prompt; clearing the
  field in the prompt removes it from the next seal. Blank instructions are
  never sealed.
- **Knowledge world — a 3D globe of your vault's KNOBEs.** A new dashboard
  section renders every sealed object as a node on a rotating globe: objects
  cluster into "continents" you can regroup by **Kind** (`content_type`),
  **Recognition** (verified / body-modified / failed / unreadable), or
  **Portfolio**, and adaptation lineage (`parents[]`) flies across the world as
  great-circle arcs. Drag to rotate, scroll to zoom, pause the idle spin, or
  reset the view. Ported from Second Brain's memory map; the 3D math is a
  dependency-free, unit-tested module (`src/world.ts`).
  - **Accessible by construction.** The canvas is `role="img"` with a
    live-updated summary; the real interactive substrate is a keyboard-navigable
    list mirror grouped by continent. Selecting an object rotates the globe to
    face it and opens its detail. The "Group by" control is an ARIA radiogroup
    with arrow-key navigation. Selection fires on the pointer up-event only
    (SC 2.5.2). Under `prefers-reduced-motion` the globe is static — no idle
    spin. Referenced-but-absent lineage parents appear as plain text rows, never
    dead focus stops.
- **Insert an example KNOBE.** A new command (and an empty-state call to action)
  drops real, verifiable KNOBE Protocol v1 example documents into a
  `KNOBE Examples/` folder so you can watch sealing, verification, and lineage
  work immediately. The bundled set includes a linked source → agent-synthesis
  pair whose parent link draws a live arc on the Knowledge world.
- **KNOBE Protocol reference (in-app).** A new command and a **Protocol guide**
  header button open a plain-language reference: the three verdicts, recognition
  states, conformance levels, the content-kind / privacy / quarantine
  vocabularies (generated from the verifier so they can't drift), the ten
  required fields, honest limits, and links to knobe.org.

### Changed

- Empty-state onboarding now offers one-click paths to insert an example or read
  the protocol reference.

### Fixed

- Re-sealing an intact KNOBE (auto-reseal on save, **Seal current note**,
  promote, or the new save prompt) no longer silently drops payload-only
  fields: the instruction set, the append-only `reseal_log`, and lineage
  `parents[]` are carried forward. Nothing is ever carried from a broken
  seal.

## [0.9.2] - 2026-07-04

### Changed

- **Conformance drift-guard for the bundled test vectors.** Added a test suite
  (`test/vector-sync.test.ts`) that locks this plugin's nine bundled conformance
  vectors to the upstream [KNOBE Protocol](https://github.com/KnobeOne/knobe-protocol)
  repository: it byte-compares each bundled vector against a clone, confirms the
  set is complete (no missing or extra vectors), and re-runs `verify()` against the
  upstream files directly to reproduce the nine official verdicts. Point it at a
  clone with the `KNOBE_PROTOCOL_DIR` environment variable; when no clone is present
  (e.g. in isolated CI) the whole block skips cleanly. This makes the plugin's
  canonical compatibility with KNOBE Protocol v1 continuously provable rather than a
  point-in-time claim. No runtime or verification behavior changed.

## [0.9.1] - 2026-07-02

### Changed

- **Confirmed state on the card button.** A verified object you have already
  confirmed — a saved-and-verified filed object, or any verified object with a
  trusted verdict — now shows a **✓ Confirmed** button (opens its details and
  seal history). Verified objects you haven't confirmed yet still show
  **Make Comment & Verify**.

## [0.9.0] - 2026-07-02

### Added

- **State-tinted title buttons.** The document title — the control you click to
  review/edit — is now a tinted button: pastel green (Verified), yellow (Body
  modified), red (Failed), or grey (Unreadable) on the Recognition board, and
  the **portfolio's own color** for filed objects. Tints are mode-aware.

### Changed

- **Clearer card action labels, by state.** Verified objects: **Make Comment &
  Verify** (unfiled) / **Make Comment & Reseal** (filed). Body modified / Failed
  / Unreadable: **Review Before Verifying**, which opens the object for review —
  for edited objects, the note opens with the changed lines highlighted.

### Fixed

- **Missing action button in portfolios.** Filed objects with a broken or
  unreadable seal showed no action button; every card now has one.

## [0.8.0] - 2026-07-02

### Added

- **Tri-state card actions.** The card button now states its truth:
  - **✓ Confirmed** (green) — saved & verified objects; opens the detail view.
  - **🔍 Make Comment and Reseal** (green/orange/red by risk) — objects not yet
    confirmed by the user; opens a comment dialog that collects your thoughts
    and seals them into the object's history, recording your trust.
  - **⚠🔍 EDITED, RECONFIRM** (orange) — filed objects edited after sealing
    (e.g. by an AI tool); opens the note itself with every changed line
    prominently highlighted, then comment & reseal from KNOBE Lens.
- **In-editor change highlights.** "EDITED, RECONFIRM" marks each line changed
  since the last verified seal directly in the editor — red tint, left bar,
  and underline — scrolled to the first change (CodeMirror line decorations).

### Fixed

- **Button text unreadable in light mode.** Obsidian's own
  `button:not(.clickable-icon)` rule out-specifies the plugin's single-class
  button styles, repainting labels with the theme text color (dark on dark
  green in light mode) and the Rescan/Verify surface gray. Button text and the
  primary-action surface are now pinned with `!important`.

## [0.7.0] - 2026-07-02

### Added

- **Saved & verified checkmark.** Filed (portfolio) objects whose seal is intact
  now carry a green "Saved & verified" badge on the card and in the detail pane.
- **Reverify flow.** Editing a filed object's body no longer goes unnoticed: the
  card shows an orange **Reverify?** button with an explanation, and the detail
  pane presents the changes since the last verified seal (additions in red
  underline, removals in red strikethrough), an optional comment field, and a
  **Reverify & reseal** action. Screen-reader users get "Added:"/"Removed:"
  prefixes on diff lines rather than color alone.
- **Seal comments (`reseal_log`).** Comments entered when resealing are stored
  as an append-only log *inside the sealed payload* — integrity-protected by
  `payload_hash`, they travel with the file and render as a "Seal history"
  section. Reverifies also record a `reverified-from` lineage parent.
- **Dark mode.** The panel now follows Obsidian's light/dark appearance toggle
  (including "Adapt to system"): warm parchment in light mode, neutral
  charcoal in dark mode, with status colors tuned for >=4.5:1 contrast in both.

### Changed

- **Filed objects are no longer auto-resealed on save.** With "Reseal on save"
  enabled, edits to a filed+trusted object previously re-sealed silently —
  laundering unreviewed changes back to "verified". Filed objects now surface
  as **Reverify?** and require an explicit, comment-carrying reseal.

### Fixed

- **Native dark-control chrome.** Card title buttons and the "Move to
  portfolio" select rendered as dark native macOS widgets on the warm canvas
  (dark-mode Macs) because they were never given an explicit background /
  `appearance`. All plugin controls are now explicitly styled, with a custom
  select chevron in both modes.
- **Button text contrast.** Colored action buttons ("Trust to file", "Rescan",
  "Verify a document…") relied on the theme-dependent `--text-on-accent` and
  could render near-black text on colored surfaces. Button text is now pinned
  white on AA-safe surfaces in both light and dark modes.

## [0.6.1] - 2026-07-02

### Fixed

- **Accessibility (from a WCAG 2.1 AA review of the board).**
  - The "Body modified" status badge (and the green/red status colors) now meet
    the 4.5:1 text-contrast minimum on the light "warm canvas" board — the theme
    defaults were tuned for a different background.
  - The Recognition board now identifies itself to assistive tech as **read-only**
    (`role="group"` with an explanatory label), so screen-reader users know those
    columns are derived verification results and aren't drop targets — filing is
    done with each card's *Move to portfolio* control.

## [0.6.0] - 2026-07-02

### Added

- **Board view.** Recognition and portfolios are now presented as columns.
  Recognition columns (Verified / Body modified / Failed / Unreadable) group
  objects by verification outcome and are **read-only** — those states are derived
  cryptographic results, not something you set. Portfolio columns are your subject
  folders.
- **Drag-and-drop filing.** Drag an object between portfolio columns to move it
  between subject folders (powered by SortableJS, **bundled** — no extra plugin).
  Dragging is portfolio-only; you can't drag into a recognition column, since
  verification status is computed, not assigned.
- **Risk-aware filing.** Filing warns before you trust a **body-modified** or
  **failed** object, so a broken seal isn't quietly filed as trusted. Clean,
  verified objects file without friction.

### Changed

- Portfolio and verification interactions polished (wrapped long titles, warmer
  canvas, clearer states). README documents the bundled SortableJS runtime.

## [0.5.0] - 2026-06-30

### Added

- **Portfolios organise filed work, and filed objects leave the main list.** Once
  an object is filed anywhere under the portfolio root, it moves out of the main
  verification table (the summary shows a `· N filed` tally) and into the
  **Portfolios** section, grouped by subject folder — each file shown with its
  status badge, click-to-open, and a re-file dropdown to move it between subjects.
  Filed objects stay reachable through *"Verify a document…"*, and re-seal after
  editing via the detail pane.

### Fixed

- **Filing a document into a new folder now actually moves the file.** Creating a
  portfolio folder and moving a note into it both used to re-fetch the
  just-created folder from Obsidian's index immediately after creating it, which
  races index registration and failed — leaving an empty folder and the note in
  place. Both now work off the folder path directly, so create-then-file is
  atomic and reliable.

## [0.4.0] - 2026-06-30

### Added

- **Verifies KNOBE.AI `knobe_version 0.1` objects too.** A second, fully distinct
  serialization — a JSON payload inside an HTML-comment / `<script>` envelope with
  a self-describing integrity block — is now parsed and cryptographically verified
  via its declared `claim-fields-join-v0.1` SHA-256, shown as Verified / Failed
  just like the PEM/B64 format. Titles come from `header.title`. The sealer still
  only writes the PEM/B64 format, and re-seal / promote now **refuse** to overwrite
  a 0.1 object so it can't be corrupted.
- **Deep "Rescan".** The toolbar button (renamed from "Re-verify") now also
  reconciles against the filesystem on click, surfacing KNOBE files that exist on
  disk but Obsidian hasn't indexed yet — in a notice listing them, so they're
  never silently missing. Bounded (skips dot-folders, caps disk reads) and only on
  an explicit click, never on the live auto-refresh.

### Fixed

- **New documents are recognised on open.** The first scan now waits for
  `onLayoutReady`, so KNOBE notes added while Obsidian was closed appear when the
  panel restores at startup (previously they could be missed until a manual
  rescan).
- **Security hardening (integrity-critical):** capped the verifiable file size and
  switched the 0.1 envelope to linear extraction to remove super-linear regex
  backtracking on adversarial input; the verifier now **refuses** (rather than
  asserting "verified") when a `claim-fields-join-v0.1` value contains the join
  separator, which would otherwise allow a separator-injection hash collision.
  *Note for the format authors: `claim-fields-join-v0.1` is not prefix-free —
  v0.2 should length-prefix fields or include field names in the preimage.*

### Changed

- The toolbar's verify button is now labelled **Rescan** (it both re-verifies and
  discovers new documents).

## [0.3.0] - 2026-06-29

### Added

- **Portfolios.** A new *Portfolios* section under *Adaptation lineage* lets you
  organise objects into real vault folders under a configurable root (default
  *KNOBE Portfolios*, set in settings). Each object you have locally marked
  **trusted** gains a *Move to portfolio* dropdown in the dashboard — pick an
  existing folder or **+ New folder…** to create one inline. Moves use Obsidian's
  link-aware rename, so backlinks follow. The control stays disabled (with a
  visible reason) until you trust the object, the result is announced through a
  dedicated polite live region, and focus returns to the moved object — never to
  nowhere.

### Fixed

- **Recognises KNOBEs with CRLF / mixed line endings.** Block detection now
  tolerates `\r\n` and doubled `\r\r\n` line terminators (common from Windows
  and some exporters). Previously such a note — even a perfectly valid seal —
  was reported *unreadable* ("no payload block found") because the marker line
  wasn't matched. Pure-LF files are byte-for-byte unaffected (the 9 reference
  conformance vectors still pass unchanged).
- **Surfaces objects this lens cannot verify instead of hiding them.** Notes
  using a legacy/variant marker (`-----BEGIN KNOBE B-----`) are now listed with
  their real title and an actionable reason (e.g. *"KNOBE block has no
  payload_hash (unsealed/legacy); re-seal this note to verify"*), rather than
  being silently skipped.

### Changed

- **Verifies every object under 1.0 rules, regardless of its declared version.**
  Present non-1.0 `spec_version` labels (2.9, 3.0, …) are premature — the on-disk
  format is 1.0 — so the version gate is gone and every object is checked under
  1.0 canonicalization. This is safe against false positives: a genuinely
  different canonicalization simply fails the hash, it can never produce a
  spurious *verified*. A non-1.0 label is surfaced as a conformance **warning**
  so the normalization stays visible. (The published KNOBE Seed v1.1, labelled
  2.9, now verifies — its hash reproduces exactly under 1.0 rules.)
- **Single source of truth for the seal marker.** The marker/prefilter is now
  defined once in the verifier and shared by the scanner, sealer, and plugin.
  Re-seal-on-save additionally guards on a verified state, so it can never
  rewrite an unsupported/legacy object as a 1.0 seal.

## [0.2.0] - 2026-06-29

### Added

- **Live dashboard auto-refresh.** The KNOBE Lens view now rescans automatically
  when vault files change — `create`, `modify`, `rename`, and `delete` — so
  sealing, importing, moving, or deleting a note updates the list without
  pressing **Re-verify**. Rescans are debounced (400 ms) to coalesce bursts
  (bulk moves, reseal-on-save), and a re-entrancy guard collapses overlapping
  scans into a single trailing pass. Auto-refreshes are **silent**: the
  `aria-live` summary only re-announces when the counts actually change, so
  screen-reader users aren't spammed on every keystroke. Listeners are bound via
  `registerEvent`, so they're removed automatically when the view closes.

### Fixed

- **A KNOBE is identified by its seal marker, not its filename.** *"Submit a
  document for verification"* previously filtered candidates by a `.knobe.md`
  filename and so could never find a note you had actually sealed — sealing
  appends the seal block in place and never renames the file — reporting
  *"No .knobe.md documents found"*. It now detects the active KNOBE by its seal
  block and lists candidates from the same vault scan the dashboard uses.
  `.knobe.md` remains an optional naming convention, never a requirement.

### Changed

- Wording across the document picker, plugin manifest, and README now refers to
  "sealed KNOBE notes" rather than implying a required `.knobe.md` extension.

## [0.1.0] - 2026-06-29

### Added

- Initial release: verify, inspect, and seal KNOBE Protocol v1 knowledge objects
  directly in an Obsidian vault — integrity status, conformance, declared
  quarantine status, local trust verdicts (never written to the file), a break
  inspector with diff/restore, and an adaptation-lineage graph with a text
  fallback. Sealing is keyless (SHA-256 integrity only), with an optional
  re-seal-on-save toggle.

[0.11.1]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.11.1
[0.11.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.11.0
[0.10.4]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.10.4
[0.10.3]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.10.3
[0.10.2]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.10.2
[0.10.1]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.10.1
[0.10.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.10.0
[0.9.2]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.9.2
[0.9.1]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.9.1
[0.9.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.9.0
[0.8.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.8.0
[0.7.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.7.0
[0.6.1]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.6.1
[0.6.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.6.0
[0.5.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.5.0
[0.4.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.4.0
[0.3.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.3.0
[0.2.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.2.0
[0.1.0]: https://github.com/KnobeDev/obsidian-knobe-lens/releases/tag/0.1.0
