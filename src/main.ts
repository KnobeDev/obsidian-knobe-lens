import { MarkdownView, Notice, Plugin, TFile, TFolder, WorkspaceLeaf, requireApiVersion } from "obsidian";
import { RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { changedLineNumbers } from "./diff";
import { verify, hasKnobeMarker, KNOBE_BEGIN_B64 } from "./lens-core";
import { isFiledUnder, isFolder, listPortfolioFolders, portfolioPath, sanitizePortfolioName, targetPathFor } from "./portfolio";
import { KNOBE_LENS_VIEW, KnobeLensView } from "./view";
import {
  carriedFields,
  descriptiveFrontmatter,
  mayEmbedBody,
  parentReceipt,
  resolveSealFields,
  sealKnobe,
  splitNote,
  wouldReplaceUnreadableSeal,
  UnassignedCodePointError,
  SealFields,
  ResealComment,
} from "./seal";
import { installSaveHook } from "./save-hook";
import { KnobeLensSettings, DEFAULT_SETTINGS, KnobeLensSettingTab, CONTENT_TYPES } from "./settings";
import { TrustLedger, Verdict, setVerdict, clearVerdict, getVerdict } from "./trust";
import { buildReportMarkdown, writeReport, KnobePickModal, reportFailedNotice } from "./report";
import { scanVault } from "./scanner";
import {
  normalizePortfolioColor,
  portfolioColor,
  PortfolioColors,
} from "./board-interactions";
import { KnobeExample } from "./examples";
import { ExamplePickerModal, writeExample, EXAMPLES_DIR } from "./examples-insert";
import { ProtocolReferenceModal } from "./protocol-reference-modal";
import { detailsToOverrides, prefillDetails } from "./seal-details";
import { SealDetailsModal } from "./seal-details-modal";
import { withinFolder, renamedVerificationFolder } from "./verification-scope";

const RESEAL_DEBOUNCE_MS = 900;
const SETTINGS_KEYS: (keyof KnobeLensSettings)[] = [
  "author", "contribution", "license", "contentType",
  "privacyLevel", "quarantineStatus", "defaultSummary", "defaultInstructions",
  "resealOnSave", "promptOnSave", "embedBodySnapshot", "portfolioRoot",
  "verificationFolder", "autoVerify",
];

/* ---- in-editor "EDITED, RECONFIRM" highlights ----------------------------
 * A CodeMirror line-decoration field. openWithEditedHighlights() dispatches
 * the changed line numbers into the active editor; the lines render with the
 * .knobe-edited-line class (red tint + underline) until the effect is cleared
 * or the note is reopened. Decorations map across further edits.
 */
const setEditedLines = StateEffect.define<number[] | null>();
const editedLinesField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setEditedLines)) continue;
      if (!e.value) return Decoration.none;
      const builder = new RangeSetBuilder<Decoration>();
      for (const ln of e.value) {
        if (ln < 1 || ln > tr.state.doc.lines) continue;
        const line = tr.state.doc.line(ln);
        builder.add(line.from, line.from, Decoration.line({ class: "knobe-edited-line" }));
      }
      return builder.finish();
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

interface Snapshot {
  hash: string;
  content: string;
}

interface PluginData {
  settings: KnobeLensSettings;
  trust: TrustLedger;
  snapshots: Record<string, Snapshot>;
  portfolioColors: PortfolioColors;
  recognitionDismissals?: Record<string, string>;
}

export default class KnobeLensPlugin extends Plugin {
  settings: KnobeLensSettings = DEFAULT_SETTINGS;
  trust: TrustLedger = {};
  private pendingPersistence: Promise<void> = Promise.resolve();
  private snapshots: Record<string, Snapshot> = {};
  private portfolioColors: PortfolioColors = {};
  private recognitionDismissals: Record<string, string> = {};
  private resealTimers = new Map<string, number>();
  private verificationTimers = new Map<string, number>();
  private unloaded = false;
  private sweepRunning = false;
  private sweepQueued = false;
  private lastSweptScope: string | null = null;
  private statusBar: HTMLElement | null = null;
  private sealPromptOpen = false;
  private restoreSaveCommand: (() => void) | null = null;

  private static readonly STATUS_LABEL: Record<string, string> = {
    verified: "KNOBE: verified",
    "verified-body-modified": "KNOBE: body modified",
    failed: "KNOBE: failed",
    unreadable: "KNOBE: unreadable",
    "not-v1": "KNOBE: not a v1 result",
  };

  async onload(): Promise<void> {
    await this.loadAll();

    this.registerView(KNOBE_LENS_VIEW, (leaf: WorkspaceLeaf) => new KnobeLensView(leaf, this));
    this.addRibbonIcon("eye", "Open KNOBE Lens", () => void this.activateView());
    this.addSettingTab(new KnobeLensSettingTab(this.app, this));

    this.addCommand({
      id: "open-dashboard",
      name: "Open KNOBE Lens dashboard",
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: "seal-knobe",
      name: "Seal current note as KNOBE",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.sealFile(file);
        return true;
      },
    });
    this.addCommand({
      id: "save-with-knobe",
      name: "Save with KNOBE details…",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.openSealPrompt(file);
        return true;
      },
    });
    this.app.workspace.onLayoutReady(() => {
      this.patchSaveCommand();
      this.lastSweptScope = this.verificationScopeKey();
      void this.verifyScopedFiles();
    });
    this.addCommand({
      id: "verify-current",
      name: "Verify current note",
      checkCallback: (checking: boolean) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) void this.verifyCurrent(file);
        return true;
      },
    });
    this.addCommand({
      id: "verify-and-report",
      name: "Submit a document for verification (create report)",
      callback: () => void this.verifyAndReport(),
    });
    this.addCommand({
      id: "insert-example",
      name: "Insert an example KNOBE document",
      callback: () => this.openExamplePicker(),
    });
    this.addCommand({
      id: "open-protocol-reference",
      name: "Open KNOBE Protocol reference",
      callback: () => this.openProtocolReference(),
    });

    this.registerEditorExtension(editedLinesField);

    this.statusBar = this.addStatusBarItem();
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => void this.updateStatusBar()));
    this.registerEvent(this.app.workspace.on("file-open", () => void this.updateStatusBar()));
    void this.updateStatusBar();

    this.registerEvent(
      this.app.vault.on("modify", (f) => {
        if (!(f instanceof TFile) || f.extension !== "md") return;
        if (this.settings.resealOnSave) this.scheduleReseal(f);
        this.scheduleVerification(f);
        if (f === this.app.workspace.getActiveFile()) void this.updateStatusBar();
      }),
    );
    this.registerEvent(this.app.vault.on("create", (f) => {
      if (f instanceof TFile && f.extension === "md") this.scheduleVerification(f);
    }));
    this.registerEvent(this.app.vault.on("delete", (f) => {
      this.cancelScheduledVerification(f.path);
      void this.pruneSnapshot(f.path);
    }));
    this.registerEvent(
      this.app.vault.on("rename", (f, oldPath) => {
        this.cancelScheduledVerification(oldPath);
        void this.renameSnapshot(oldPath, f.path);
        if (f instanceof TFolder) {
          const folder = renamedVerificationFolder(this.settings.verificationFolder, oldPath, f.path);
          if (folder !== this.settings.verificationFolder) {
            this.settings.verificationFolder = folder;
            void this.saveSettings();
          }
        }
        if (f instanceof TFile && f.extension === "md") this.scheduleVerification(f);
      }),
    );
  }

  /* ---- save-with-KNOBE prompt (Ctrl/Cmd+S) ---- */

  /** Tie the KNOBE details prompt into the app's native save (Ctrl/Cmd+S and
   *  the "Save current file" command). Obsidian exposes no public save hook, so
   *  this wraps the `editor:save-file` command callback — the established
   *  pattern for save-triggered plugins — and restores the original on unload.
   *  Fails soft if the internal shape ever changes: the "Save with KNOBE
   *  details…" palette command still works, and a hotkey can be bound to it. */
  private patchSaveCommand(): void {
    try {
      type CommandDef = { callback?: () => unknown };
      const app = this.app as unknown as { commands?: { commands?: Record<string, CommandDef> } };
      const save = app.commands?.commands?.["editor:save-file"];
      // installSaveHook wraps the native save and returns an identity-checked
      // restorer (null if there is no callable command — then only the palette
      // command / a user hotkey reaches the prompt).
      this.restoreSaveCommand = installSaveHook(save, () => {
        if (!this.settings.promptOnSave) return;
        const file = this.app.workspace.getActiveFile();
        if (file && file.extension === "md") void this.openSealPrompt(file);
      });
    } catch (e) {
      console.error("[knobe-lens] could not hook the save command:", e);
    }
  }

  /** What to tell the user when a seal step threw: the reason when it is one
   *  they can act on, otherwise the generic line for that step. */
  private static sealFailureMessage(e: unknown, generic: string): string {
    if (e instanceof UnassignedCodePointError) {
      return `Not sealed: the details contain ${e.codePoint}, a character this version of Obsidian does not recognize, so verifiers could disagree about the seal. Remove it, or update Obsidian.`;
    }
    return generic;
  }

  private static readonly UNREADABLE_SEAL_NOTICE =
    "Not re-sealed: KNOBE Lens can't read this note's seal. To seal the note afresh, remove the old payload block first.";

  /** Prompt for KNOBE details — prefilled from settings/frontmatter, or from
   *  the note's existing seal — and seal the result straight into the note. */
  async openSealPrompt(file: TFile): Promise<void> {
    if (this.sealPromptOpen) return; // a held-down Ctrl+S must not stack prompts
    try {
      const raw = await this.app.vault.read(file);
      if (this.isForeignKnobe(raw)) {
        new Notice("This note is a KNOBE.AI 0.1 object; KNOBE Lens seals the PEM/B64 format. Re-sealing would corrupt it.");
        return;
      }
      if (await wouldReplaceUnreadableSeal(raw)) {
        new Notice(KnobeLensPlugin.UNREADABLE_SEAL_NOTICE);
        return;
      }
      const alreadySealed = raw.includes(KNOBE_BEGIN_B64);
      const payload = alreadySealed ? (await verify(raw)).payload : null;
      const initial = prefillDetails(this.settings, this.fieldsFor(file), payload);
      this.sealPromptOpen = true;
      new SealDetailsModal(this.app, {
        fileName: file.basename,
        initial,
        alreadySealed,
        onClosed: () => { this.sealPromptOpen = false; },
        onSubmit: async (details) => {
          try {
            const overrides = detailsToOverrides(details);
            // The debounced auto-reseal must not race the prompt's own write —
            // its later run is an idempotent no-op on what we seal here anyway.
            this.cancelScheduledReseal(file.path);
            // Re-read: the note may have kept changing while the prompt was open.
            const latest = await this.app.vault.read(file);
            if (await wouldReplaceUnreadableSeal(latest)) return KnobeLensPlugin.UNREADABLE_SEAL_NOTICE;
            const sealed = await this.buildSealed(file, latest, overrides);
            if (sealed !== latest) await this.app.vault.modify(file, sealed);
            new Notice(`Sealed "${overrides.title}" as KNOBE`);
            return null;
          } catch (e) {
            console.error("[knobe-lens] save-with-knobe failed:", e);
            return KnobeLensPlugin.sealFailureMessage(e, "Sealing failed — see the developer console.");
          }
        },
      }).open();
    } catch (e) {
      // Never leave the re-entrancy flag stuck, or every future Ctrl+S no-ops.
      this.sealPromptOpen = false;
      console.error("[knobe-lens] openSealPrompt failed:", e);
      new Notice("Could not open the KNOBE save prompt — see the developer console.");
    }
  }

  /* ---- sealing ---- */

  private fieldsFor(file: TFile): SealFields {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    const s = this.settings;
    const str = (v: unknown, d: string) => (typeof v === "string" && v.trim() ? v : d);
    const today = new Date().toISOString().slice(0, 10);
    return {
      title: str(fm.title, file.basename),
      summary: str(fm.summary, s.defaultSummary || "(no summary provided)"),
      content_type: str(fm.content_type, s.contentType),
      created_date: str(fm.created_date, today),
      license: str(fm.license, s.license),
      privacy_level: str(fm.privacy_level, s.privacyLevel),
      quarantine_status: str(fm.quarantine_status, s.quarantineStatus),
      attribution: { sources: [{ author: s.author || "unknown", contribution: s.contribution || "authorship" }] },
    };
  }

  private ensureFrontmatter(frontmatter: string, fields: SealFields): string {
    if (frontmatter.trim()) return frontmatter;
    return `---\ntitle: ${JSON.stringify(fields.title)}\nspec_version: "1.0"\n---`;
  }

  /** Descriptive managed fields the user has explicitly set in the note's
   *  frontmatter. On re-seal these override the last-sealed payload — frontmatter
   *  is the human source of truth for them (see FRONTMATTER_DESCRIPTIVE). */
  private frontmatterDescriptive(file: TFile): Partial<SealFields> {
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
    return descriptiveFrontmatter(fm, CONTENT_TYPES);
  }

  /** Resolve the full field set for a (re)seal: settings/frontmatter defaults,
   *  then the last-sealed payload (stable dates, trust posture, opaque fields),
   *  then explicit frontmatter edits to descriptive fields, then caller overrides. */
  private async resolveFields(file: TFile, raw: string, overrides: Partial<SealFields>): Promise<SealFields> {
    const carried = await carriedFields(raw);
    return resolveSealFields(this.fieldsFor(file), carried, this.frontmatterDescriptive(file), overrides);
  }

  private async buildSealed(file: TFile, raw: string, overrides: Partial<SealFields> = {}): Promise<string> {
    const { frontmatter, body } = splitNote(raw);
    const fields = await this.resolveFields(file, raw, overrides);
    return this.buildSealedParts(frontmatter, body, fields);
  }

  private buildSealedParts(frontmatter: string, body: string, fields: SealFields): Promise<string> {
    // Privacy guard (fail-closed): never embed a second copy of restricted — or
    // unrecognized-privacy — content.
    const embedBody = mayEmbedBody(this.settings.embedBodySnapshot, fields.privacy_level);
    return sealKnobe(this.ensureFrontmatter(frontmatter, fields), body, fields, { embedBody });
  }

  /** A note carrying a non-B64 KNOBE envelope (e.g. the KNOBE.AI 0.1 HTML format)
   *  that the B64 sealer must never overwrite — doing so would corrupt it. */
  private isForeignKnobe(raw: string): boolean {
    return raw.includes("KNOBE_PAYLOAD_START") && !raw.includes(KNOBE_BEGIN_B64);
  }

  async sealFile(file: TFile): Promise<void> {
    try {
      const raw = await this.app.vault.read(file);
      if (this.isForeignKnobe(raw)) {
        new Notice("This note is a KNOBE.AI 0.1 object; KNOBE Lens seals the PEM/B64 format. Re-sealing would corrupt it.");
        return;
      }
      if (await wouldReplaceUnreadableSeal(raw)) {
        new Notice(KnobeLensPlugin.UNREADABLE_SEAL_NOTICE);
        return;
      }
      const sealed = await this.buildSealed(file, raw);
      const title = this.fieldsFor(file).title;
      if (sealed !== raw) {
        await this.app.vault.modify(file, sealed);
        new Notice(`Sealed "${title}" as KNOBE`);
      } else {
        new Notice(`"${title}" is already up to date.`);
      }
    } catch (e) {
      console.error("[knobe-lens] sealFile failed:", e);
      new Notice(KnobeLensPlugin.sealFailureMessage(e, "Sealing failed — see the developer console."));
    }
  }

  /** Promote a verified, quarantined object to trusted by re-sealing, recording
   *  the prior object as a parent (lineage). An authoring action: a NEW seal.
   *  Refuses to run on a broken seal — that would launder a tampered record. */
  async promote(file: TFile): Promise<void> {
    try {
      const raw = await this.app.vault.read(file);
      if (this.isForeignKnobe(raw)) {
        new Notice("Cannot promote: this is a KNOBE.AI 0.1 object, which this tool can't re-seal.");
        return;
      }
      const current = await verify(raw);
      if (current.state !== "verified") {
        new Notice("Cannot promote: the seal is not intact. Inspect or re-seal first.");
        return;
      }
      const oldHash = current.computed;
      const existing: unknown[] = Array.isArray(current.payload?.parents) ? current.payload.parents : [];
      const parentTitle = typeof current.payload?.title === "string" ? current.payload.title : undefined;
      const parents = oldHash ? [...existing, parentReceipt(oldHash, "supersedes", parentTitle)] : existing;
      const sealed = await this.buildSealed(file, raw, { quarantine_status: "trusted", parents });
      if (sealed !== raw) await this.app.vault.modify(file, sealed);
      new Notice("Promoted to trusted — re-sealed; previous object recorded as parent.");
    } catch (e) {
      console.error("[knobe-lens] promote failed:", e);
      new Notice(KnobeLensPlugin.sealFailureMessage(e, "Promote failed — see the developer console."));
    }
  }

  /** Re-verify flow for a filed object that was edited since sealing: re-seal the
   *  current content, append the author's comment to the payload's reseal_log, and
   *  record the prior object as a "reverified-from" parent. Also records a local
   *  "trusted" verdict on the new hash and clears the now-stale one. Refuses on a
   *  broken seal (would launder a tampered record). The comment is optional. */
  async resealWithComment(file: TFile, comment: string): Promise<void> {
    try {
      const raw = await this.app.vault.read(file);
      if (this.isForeignKnobe(raw)) {
        new Notice("Cannot reseal: this is a KNOBE.AI 0.1 object, which this tool can't re-seal.");
        return;
      }
      const current = await verify(raw);
      // Seal block must be intact (verified or body-modified) — never reseal a
      // failed/unreadable object.
      if (current.state !== "verified" && current.state !== "verified-body-modified") {
        new Notice("Cannot reverify: the seal is not intact. Inspect it first.");
        return;
      }
      const p = current.payload ?? {};
      const oldHash = current.computed;
      const note = comment.trim();

      // Append to the existing reseal_log (append-only history), only when the
      // author actually left a comment — an empty reseal must stay byte-stable.
      const prevLog: unknown[] = Array.isArray(p.reseal_log) ? p.reseal_log : [];
      let reseal_log = prevLog;
      if (note) {
        const entry: ResealComment = { at: new Date().toISOString(), comment: note };
        if (typeof p.body_hash === "string") entry.prev_body_hash = p.body_hash;
        if (oldHash) entry.prev_payload_hash = oldHash;
        reseal_log = [...prevLog, entry];
      }

      // Preserve existing lineage parents and add a reverified-from edge (mirrors promote()).
      const existing: unknown[] = Array.isArray(p.parents) ? p.parents : [];
      const parentTitle = typeof p.title === "string" ? p.title : undefined;
      const parents = oldHash ? [...existing, parentReceipt(oldHash, "supersedes", parentTitle)] : existing;

      const sealed = await this.buildSealed(file, raw, { reseal_log, parents });
      if (sealed === raw) {
        new Notice("Nothing to reverify — content and seal are already current.");
        return;
      }
      await this.app.vault.modify(file, sealed);

      // Bind trust to the new content hash and drop the stale verdict.
      const newHash = (await verify(sealed)).computed;
      if (newHash) await this.setVerdict(newHash, "trusted", note || "Reverified after edit");
      if (oldHash && oldHash !== newHash) await this.clearVerdict(oldHash);
      new Notice(`Reverified and resealed "${this.fieldsFor(file).title}".`);
    } catch (e) {
      console.error("[knobe-lens] resealWithComment failed:", e);
      new Notice(KnobeLensPlugin.sealFailureMessage(e, "Reverify failed — see the developer console."));
    }
  }

  /** Open a note and prominently mark every line that changed since the last
   *  verified seal (red tint + underline), scrolled to the first change. Used
   *  by the card's "EDITED, RECONFIRM" action. */
  async openWithEditedHighlights(file: TFile): Promise<void> {
    const snap = this.snapshotFor(file.path);
    const leaf = this.app.workspace.getLeaf(true);
    if (leaf) await leaf.openFile(file);
    if (!snap) {
      new Notice("No last-verified snapshot to compare against.");
      return;
    }
    try {
      const raw = await this.app.vault.read(file);
      // Full-content diff: line numbers land directly on file lines. The seal
      // block and frontmatter are identical between snapshot and a body-edited
      // file, so only real edits highlight.
      const lines = changedLineNumbers(snap.content, raw);
      if (lines.length === 0) {
        new Notice("No line-level changes since the last verified seal.");
        return;
      }
      const view = leaf.view instanceof MarkdownView ? leaf.view : null;
      const cm = (view?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
      if (!cm) {
        new Notice(`${lines.length} line(s) changed since sealing — see the KNOBE Lens diff.`);
        return;
      }
      const clamped = lines.filter((n) => n >= 1 && n <= cm.state.doc.lines);
      const first = clamped[0] ? cm.state.doc.line(clamped[0]).from : 0;
      cm.dispatch({
        effects: [setEditedLines.of(clamped), EditorView.scrollIntoView(first, { y: "center" })],
        selection: { anchor: first },
      });
      new Notice(`${clamped.length} changed line(s) highlighted. Review, then Comment & reseal in KNOBE Lens.`);
    } catch (e) {
      console.error("[knobe-lens] openWithEditedHighlights failed:", e);
      new Notice("Could not highlight changes — see the developer console.");
    }
  }

  private cancelScheduledReseal(path: string): void {
    const prev = this.resealTimers.get(path);
    if (prev) {
      window.clearTimeout(prev);
      this.resealTimers.delete(path);
    }
  }

  private cancelScheduledVerification(path: string): void {
    const timer = this.verificationTimers.get(path);
    if (timer !== undefined) window.clearTimeout(timer);
    this.verificationTimers.delete(path);
  }

  private scheduleVerification(file: TFile): void {
    const path = file.path;
    this.cancelScheduledVerification(path);
    if (!this.settings.autoVerify || !withinFolder(path, this.settings.verificationFolder)) return;
    this.verificationTimers.set(path, window.setTimeout(() => {
      this.verificationTimers.delete(path);
      void this.verifyInBackground(file);
    }, 500));
  }

  /** Verification only records intact snapshots; it never grants trust or writes notes. */
  private async verifyInBackground(file: TFile, persist = true): Promise<boolean> {
    const path = file.path;
    if (this.unloaded || !this.settings.autoVerify || !withinFolder(path, this.settings.verificationFolder)) return false;
    if (this.app.vault.getAbstractFileByPath(path) !== file) return false;
    try {
      // Cheap cached probe first: most notes carry no seal and need no disk read.
      if (!hasKnobeMarker(await this.app.vault.cachedRead(file))) return false;
      const raw = await this.app.vault.read(file);
      if (!hasKnobeMarker(raw)) return false;
      const result = await verify(raw);
      if (this.unloaded || file.path !== path || !this.settings.autoVerify
        || !withinFolder(path, this.settings.verificationFolder)
        || this.app.vault.getAbstractFileByPath(path) !== file) return false;
      // Do not save a stale result if an edit arrived during verification.
      if (await this.app.vault.read(file) !== raw) { this.scheduleVerification(file); return false; }
      if (this.unloaded || !this.settings.autoVerify || file.path !== path
        || !withinFolder(path, this.settings.verificationFolder)
        || this.app.vault.getAbstractFileByPath(path) !== file) return false;
      const changed = result.state === "verified" && !!result.computed
        && this.stageSnapshot(path, result.computed, raw);
      if (changed && persist) await this.persist();
      return changed;
    } catch (e) {
      console.error("[knobe-lens] background verification failed:", e);
      return false;
    }
  }

  async verifyScopedFiles(): Promise<void> {
    if (!this.settings.autoVerify || this.unloaded) return;
    // One sweep at a time; a request during a sweep queues exactly one more.
    if (this.sweepRunning) { this.sweepQueued = true; return; }
    this.sweepRunning = true;
    try {
      await this.sweepScopedFiles();
    } finally {
      this.sweepRunning = false;
    }
    if (this.sweepQueued) {
      this.sweepQueued = false;
      await this.verifyScopedFiles();
    }
  }

  private async sweepScopedFiles(): Promise<void> {
    let changed = false;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (this.unloaded) break;
      changed = await this.verifyInBackground(file, false) || changed;
    }
    if (changed && !this.unloaded) {
      try { await this.persist(); }
      catch (e) { console.error("[knobe-lens] could not persist verified snapshots:", e); }
    }
  }

  private scheduleReseal(file: TFile): void {
    this.cancelScheduledReseal(file.path);
    const id = window.setTimeout(() => {
      this.resealTimers.delete(file.path);
      if (!this.app.vault.getAbstractFileByPath(file.path)) return;
      void this.resealIfKnobe(file);
    }, RESEAL_DEBOUNCE_MS);
    this.resealTimers.set(file.path, id);
  }

  private async resealIfKnobe(file: TFile): Promise<void> {
    try {
      const raw = await this.app.vault.read(file);
      // Reseal only ever applies to the PEM/B64 format the sealer produces. The
      // marker prefilter also matches legacy bare-B variants and the KNOBE.AI 0.1
      // HTML envelope; re-sealing one of those would rewrite it as a 1.0 B64 seal
      // and corrupt the author's object. Require a real B64 block before going on.
      if (!raw.includes(KNOBE_BEGIN_B64)) return;
      // Filed (portfolio) objects are deliberately NOT auto-resealed. A body edit
      // to a filed object must surface as "needs reverify" and require an explicit,
      // comment-carrying reseal (resealWithComment) — silently re-sealing it would
      // re-verify content the user hasn't re-reviewed, defeating the reverify flow.
      if (isFiledUnder(file.path, this.settings.portfolioRoot)) return;
      // Only re-seal notes whose existing B64 seal is intact — never launder a
      // broken/unsupported one. Reseal exists to keep a working seal valid.
      const state = (await verify(raw)).state;
      if (state !== "verified" && state !== "verified-body-modified") return;
      const sealed = await this.buildSealed(file, raw);
      if (sealed !== raw) await this.app.vault.modify(file, sealed); // idempotent -> no loop
    } catch (e) {
      console.error("[knobe-lens] reseal-on-save failed:", e);
    }
  }

  /* ---- last-verified snapshots ---- */

  snapshotFor(path: string): Snapshot | null {
    return this.snapshots[path] ?? null;
  }

  /** Stage a snapshot in memory; returns true if it changed. Caller persists. */
  stageSnapshot(path: string, hash: string, content: string): boolean {
    const cur = this.snapshots[path];
    if (cur && cur.hash === hash) return false;
    this.snapshots = { ...this.snapshots, [path]: { hash, content } };
    return true;
  }

  private async pruneSnapshot(path: string): Promise<void> {
    if (!(path in this.snapshots)) return;
    const next = { ...this.snapshots };
    delete next[path];
    this.snapshots = next;
    await this.persist();
  }

  private async renameSnapshot(oldPath: string, newPath: string): Promise<void> {
    if (!(oldPath in this.snapshots)) return;
    const next = { ...this.snapshots };
    next[newPath] = next[oldPath];
    delete next[oldPath];
    this.snapshots = next;
    await this.persist();
  }

  async restoreSnapshot(file: TFile): Promise<void> {
    const snap = this.snapshots[file.path];
    if (!snap) {
      new Notice("No last-verified snapshot available to restore.");
      return;
    }
    try {
      await this.app.vault.modify(file, snap.content);
      new Notice("Restored the last-verified version.");
    } catch (e) {
      console.error("[knobe-lens] restore failed:", e);
      new Notice("Restore failed — see the developer console.");
    }
  }

  /** Restore the body from a self-contained ext_body_snapshot, then re-seal.
   *  Only trustworthy when the payload itself is intact. */
  async restoreFromEmbedded(file: TFile): Promise<void> {
    try {
      const raw = await this.app.vault.read(file);
      const r = await verify(raw);
      const snap = r.payload?.ext_body_snapshot;
      if (r.state !== "verified" && r.state !== "verified-body-modified") {
        new Notice("Cannot restore: the sealed payload is not intact.");
        return;
      }
      if (typeof snap !== "string") {
        new Notice("This object has no embedded body snapshot.");
        return;
      }
      const { frontmatter } = splitNote(raw);
      // Restoring the body must not shed payload context; same precedence as a reseal.
      const fields = await this.resolveFields(file, raw, {});
      const sealed = await this.buildSealedParts(frontmatter, snap, fields);
      if (sealed !== raw) await this.app.vault.modify(file, sealed);
      new Notice("Restored body from the embedded snapshot.");
    } catch (e) {
      console.error("[knobe-lens] restoreFromEmbedded failed:", e);
      new Notice("Restore failed — see the developer console.");
    }
  }

  /* ---- trust verdicts (never written to the file) ---- */

  setVerdict(hash: string, verdict: Verdict, note: string): Promise<void> {
    return this.updateTrust((ledger) => setVerdict(ledger, hash, verdict, note, new Date().toISOString()));
  }

  setVerdicts(hashes: readonly string[], verdict: Verdict, note: string): Promise<void> {
    return this.updateTrust((ledger) => {
      const at = new Date().toISOString();
      for (const hash of hashes) {
        // The batch only authorizes new verdicts. Respect any decision that
        // arrived after confirmation while another write was pending.
        if (!getVerdict(ledger, hash)) ledger = setVerdict(ledger, hash, verdict, note, at);
      }
      return ledger;
    });
  }

  clearVerdict(hash: string): Promise<void> {
    return this.updateTrust((ledger) => clearVerdict(ledger, hash));
  }

  private updateTrust(update: (ledger: TrustLedger) => TrustLedger): Promise<void> {
    return this.queuePersistence(async () => {
      const next = update(this.trust);
      if (next === this.trust) return;
      await this.writePluginData(next);
      this.trust = next;
    });
  }

  isRecognitionDismissed(path: string, hash: string | null): boolean {
    return hash !== null && this.recognitionDismissals[path] === hash;
  }

  dismissRecognition(path: string, hash: string): Promise<void> {
    return this.queuePersistence(async () => {
      if (this.isRecognitionDismissed(path, hash)) return;
      const next = { ...this.recognitionDismissals, [path]: hash };
      await this.writePluginData(this.trust, next);
      this.recognitionDismissals = next;
    });
  }

  /* ---- portfolios (real vault folders under a configurable root) ---- */

  /** The configured portfolio root folder, or null if it doesn't exist yet. */
  portfolioRootFolder(): TFolder | null {
    const f = this.app.vault.getAbstractFileByPath(this.settings.portfolioRoot);
    return isFolder(f) ? f : null;
  }

  /** Immediate portfolio subfolders, sorted; empty if the root doesn't exist. */
  portfolioFolders(): TFolder[] {
    return listPortfolioFolders(this.portfolioRootFolder());
  }

  portfolioColor(folderPath: string, index: number): string {
    return portfolioColor(folderPath, index, this.portfolioColors);
  }

  async setPortfolioColor(folderPath: string, color: string): Promise<void> {
    const safe = normalizePortfolioColor(color);
    if (!safe) return;
    this.portfolioColors = { ...this.portfolioColors, [folderPath]: safe };
    await this.persist();
  }

  /** Create a portfolio folder under the root (lazily creating the root) and
   *  return its vault path. Returns the path string rather than re-fetching the
   *  TFolder from the index — that re-fetch can race the index registration and
   *  spuriously fail right after the folder is created on disk. Throws an Error
   *  with a user-facing message on collision/failure. */
  async createPortfolioFolder(rawName: string): Promise<string> {
    // Re-sanitise here too: this is the plugin's public method, reachable by
    // callers other than the modal — never trust the name to be clean.
    const name = sanitizePortfolioName(rawName);
    if (!name) throw new Error("Enter a folder name without \\ / : * ? \" < > | characters.");
    const root = this.settings.portfolioRoot;
    if (!this.app.vault.getAbstractFileByPath(root)) {
      await this.app.vault.createFolder(root);
    }
    const path = portfolioPath(root, name);
    if (this.app.vault.getAbstractFileByPath(path)) {
      throw new Error(`A portfolio named "${name}" already exists.`);
    }
    await this.app.vault.createFolder(path);
    return path;
  }

  /** Move a file into the portfolio folder at `folderPath`, updating inbound
   *  links. No-op if it's already there. Works off the path directly (the folder
   *  exists on disk — just created or chosen from the index) so it can't race the
   *  index registration. The resulting vault 'rename' event drives the dashboard's
   *  auto-refresh — this method deliberately does not touch the view. */
  async moveToPortfolio(file: TFile, folderPath: string): Promise<void> {
    if (file.parent?.path === folderPath) return;
    const target = targetPathFor(folderPath, file.name);
    if (this.app.vault.getAbstractFileByPath(target)) {
      const folderName = folderPath.split("/").pop() ?? folderPath;
      throw new Error(`A file named "${file.name}" already exists in "${folderName}".`);
    }
    await this.app.fileManager.renameFile(file, target);
  }

  /* ---- view ---- */

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(KNOBE_LENS_VIEW)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: KNOBE_LENS_VIEW, active: true });
    }
    if (requireApiVersion("1.7.2")) {
      await workspace.revealLeaf(leaf);
    } else {
      workspace.setActiveLeaf(leaf, { focus: true });
    }
  }

  /* ---- status bar + verify command ---- */

  private async updateStatusBar(): Promise<void> {
    if (!this.statusBar) return;
    try {
      const file = this.app.workspace.getActiveFile();
      if (!file || file.extension !== "md") { this.statusBar.setText(""); return; }
      const raw = await this.app.vault.cachedRead(file);
      if (!hasKnobeMarker(raw)) { this.statusBar.setText(""); return; }
      const r = await verify(raw);
      this.statusBar.setText(KnobeLensPlugin.STATUS_LABEL[r.state] ?? "");
    } catch (e) {
      console.error("[knobe-lens] status bar update failed:", e);
      this.statusBar.setText("");
    }
  }

  async verifyCurrent(file: TFile): Promise<void> {
    try {
      const r = await verify(await this.app.vault.read(file));
      // A non-v1 file gets its own plain sentence, never a state · conformance pair.
      new Notice(r.state === "not-v1" ? `KNOBE: ${r.reason ?? "not a KNOBE v1 result."}` : `KNOBE: ${r.state} · conformance ${r.conformance}`);
    } catch (e) {
      console.error("[knobe-lens] verify failed:", e);
      new Notice("Verify failed — see the developer console.");
    }
  }

  /** Verify a chosen document and write a shareable Markdown report. Uses the
   *  active KNOBE if there is one, otherwise prompts to pick one. Local only. */
  async verifyAndReport(file?: TFile): Promise<void> {
    const run = async (f: TFile): Promise<void> => {
      try {
        const result = await verify(await this.app.vault.read(f));
        const generatedAt = new Date().toISOString();
        // Trust verdicts are keyed by KNOBE v1 payload hashes only.
        const verdict = result.state === "not-v1" ? null : getVerdict(this.trust, result.computed);
        const md = buildReportMarkdown({ file: f, result, verdict, generatedAt });
        const note = await writeReport(this.app, f, md, generatedAt);
        const leaf = this.app.workspace.getLeaf(true);
        if (leaf) await leaf.openFile(note);
        new Notice(`KNOBE report created for "${f.basename}"`);
      } catch (e) {
        console.error("[knobe-lens] verifyAndReport failed:", e);
        reportFailedNotice();
      }
    };

    // A KNOBE is identified by its seal marker — the same definition the
    // dashboard scans by — not by a `.knobe.md` filename. Sealing never renames
    // a note, so a name-based filter would miss every document a user sealed.
    const hasSeal = async (f: TFile): Promise<boolean> =>
      f.extension === "md" && hasKnobeMarker(await this.app.vault.cachedRead(f));

    const target = file ?? this.app.workspace.getActiveFile() ?? undefined;
    if (target && (await hasSeal(target))) {
      void run(target);
      return;
    }
    const candidates = (await scanVault(this.app)).map((row) => row.file);
    if (!candidates.length) {
      new Notice("No sealed KNOBE notes found in this vault.");
      return;
    }
    new KnobePickModal(this.app, candidates, (f) => void run(f)).open();
  }

  /* ---- protocol content: examples + reference ---- */

  /** Open the example picker. Discoverable from the command palette and the
   *  dashboard's empty state, so a new user can try a real KNOBE immediately. */
  openExamplePicker(): void {
    new ExamplePickerModal(this.app, (examples) => this.insertExamples(examples)).open();
  }

  openProtocolReference(): void {
    new ProtocolReferenceModal(this.app).open();
  }

  /** Write the chosen bundled examples into the vault and open the first one.
   *  The vault 'create' events drive the dashboard's own refresh. */
  async insertExamples(examples: KnobeExample[]): Promise<void> {
    if (!examples.length) return;
    try {
      let firstFile: TFile | null = null;
      for (const ex of examples) {
        const f = await writeExample(this.app, ex);
        firstFile = firstFile ?? f;
      }
      if (firstFile) {
        const leaf = this.app.workspace.getLeaf(true);
        if (leaf) await leaf.openFile(firstFile);
      }
      new Notice(
        examples.length === 1
          ? `Inserted "${examples[0].title}" into ${EXAMPLES_DIR}/.`
          : `Inserted ${examples.length} example KNOBEs into ${EXAMPLES_DIR}/.`,
      );
    } catch (e) {
      console.error("[knobe-lens] insert example failed:", e);
      new Notice("Could not insert the example — see the developer console.");
    }
  }

  /* ---- persistence ---- */

  private async loadAll(): Promise<void> {
    const data = ((await this.loadData()) ?? {}) as Partial<PluginData> & Partial<KnobeLensSettings>;
    const rawSettings = (data.settings ?? data) as Record<string, unknown>;
    const migrated: Partial<KnobeLensSettings> = {};
    for (const k of SETTINGS_KEYS) if (k in rawSettings) (migrated as Record<string, unknown>)[k] = rawSettings[k];
    this.settings = Object.assign({}, DEFAULT_SETTINGS, migrated);
    this.trust = data.trust ?? {};
    this.snapshots = data.snapshots ?? {};
    const dismissals = data.recognitionDismissals;
    this.recognitionDismissals = dismissals && typeof dismissals === "object" && !Array.isArray(dismissals)
      ? dismissals : {};
    this.portfolioColors = data.portfolioColors
      && typeof data.portfolioColors === "object"
      && !Array.isArray(data.portfolioColors)
      ? data.portfolioColors
      : {};
  }

  persist(): Promise<void> {
    return this.queuePersistence(() => this.writePluginData(this.trust));
  }

  private queuePersistence(write: () => Promise<void>): Promise<void> {
    const pending = this.pendingPersistence.then(write);
    // Return the original rejection to its caller, and let subsequent writes run.
    this.pendingPersistence = pending.catch(() => {});
    return pending;
  }

  private async writePluginData(
    trust: TrustLedger, recognitionDismissals = this.recognitionDismissals,
  ): Promise<void> {
    const data: PluginData = {
      settings: { ...this.settings },
      trust,
      snapshots: this.snapshots,
      portfolioColors: this.portfolioColors,
      recognitionDismissals,
    };
    await this.saveData(data);
  }

  async saveSettings(): Promise<void> {
    await this.persist();
    // Only a change of verification scope warrants a sweep; typing an author
    // name or toggling an unrelated option must not re-read the vault.
    const scope = this.verificationScopeKey();
    if (scope !== this.lastSweptScope) {
      this.lastSweptScope = scope;
      void this.verifyScopedFiles();
    }
  }

  private verificationScopeKey(): string {
    return this.settings.autoVerify + "\u0000" + this.settings.verificationFolder;
  }

  onunload(): void {
    this.unloaded = true;
    for (const id of this.verificationTimers.values()) window.clearTimeout(id);
    this.verificationTimers.clear();
    for (const id of this.resealTimers.values()) window.clearTimeout(id);
    this.resealTimers.clear();
    this.restoreSaveCommand?.();
    this.restoreSaveCommand = null;
  }
}
