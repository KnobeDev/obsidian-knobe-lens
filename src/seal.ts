/**
 * seal.ts — KNOBE Protocol v1 sealer.
 *
 * Writes a sealed .knobe.md. Keyless: integrity hash only, no signature, no
 * secret. Reuses lens-core's canonicalization (payloadHashOf / bodyHashOf) so
 * sealed output verifies under the exact same rules — no drift between seal and
 * verify. Gated by round-trip + idempotency tests (test/seal.test.ts).
 */

import { payloadHashOf, bodyHashOf, verify, KNOBE_BEGIN_B64, KNOBE_END_B64 } from "./lens-core";

/** One entry in a note's reseal history. Written into the sealed payload (so it
 *  round-trips with the file and is covered by payload_hash), appended only on an
 *  explicit, comment-carrying reseal — never by auto-reseal-on-save. All fields
 *  are strings so the value never trips the conformance numeric-path check. */
export interface ResealComment {
  /** ISO timestamp of the reseal. */
  at: string;
  /** The author's note about what changed. */
  comment: string;
  /** body_hash in effect just before this reseal (optional). */
  prev_body_hash?: string;
  /** payload_hash the reseal descends from (optional; ties to lineage). */
  prev_payload_hash?: string;
}

export interface SealFields {
  title: string;
  summary: string;
  content_type: string;
  created_date: string;
  license: string;
  privacy_level: string;
  quarantine_status: string;
  attribution: { sources: Array<Record<string, unknown>> };
  /** Plain-language instruction set for AI/readers, sealed into the payload.
   *  Advisory by protocol posture — never absolute. Omitted when blank. */
  instructions?: string;
  /** Append-only log of reseal comments, carried inside the sealed payload. */
  reseal_log?: unknown[];
  [k: string]: unknown;
}

const BEGIN = KNOBE_BEGIN_B64;
const END = KNOBE_END_B64;

// Two BEGIN markers can share five dashes: the second starts this far after the first.
const MARKER_OVERLAP_STEP = BEGIN.length - 5;

/** `text` without its trailing payload block and the line breaks before it, for
 *  re-sealing. Only whitespace may follow the last END marker, and no other
 *  BEGIN marker may start between the block's BEGIN marker and that END marker;
 *  otherwise `text` is returned unchanged. CR and LF both count as line breaks,
 *  so a CRLF note re-seals cleanly. Plain searches from the end: a pattern
 *  anchored at the end of the text is retried from every line break of a long run. */
export function stripTrailingBlock(text: string): string {
  const end = text.lastIndexOf(END);
  if (end === -1 || text.slice(end + END.length).trim() !== "") return text;
  const last = end > 0 ? text.lastIndexOf(BEGIN, end - 1) : -1;
  if (last === -1) return text;
  // The block opens at the last BEGIN marker, or at one that overlaps it.
  const earlier = last - MARKER_OVERLAP_STEP;
  const begin = earlier >= 0 && text.startsWith(BEGIN, earlier) ? earlier : last;
  const fits = (at: number) => at + BEGIN.length <= end;
  const open = fits(begin) ? begin : fits(last) ? last : -1;
  if (open === -1) return text;
  let start = open;
  while (start > 0 && (text[start - 1] === "\n" || text[start - 1] === "\r")) start--;
  return text.slice(0, start);
}
const RECOMPUTED_FIELDS = new Set(["spec_version", "payload_hash", "body_hash", "ext_body_snapshot"]);

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/**
 * Carry an intact payload into a new seal without shedding optional or extension
 * fields. Hash fields and the plugin-managed body snapshot are recomputed by the
 * sealer. Attribution overrides update matching sources while preserving source
 * metadata and additional contributors.
 */
export function mergePayloadFields(
  existing: Record<string, unknown>,
  overrides: Partial<SealFields>,
): Record<string, unknown> {
  const carried: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing)) {
    if (!RECOMPUTED_FIELDS.has(key)) carried[key] = value;
  }

  const merged: Record<string, unknown> = { ...carried, ...overrides };
  const oldAttribution = record(carried.attribution);
  const newAttribution = record(overrides.attribution);
  const oldSources: unknown[] | null = oldAttribution && Array.isArray(oldAttribution.sources) ? oldAttribution.sources : null;
  const newSources: unknown[] | null = newAttribution && Array.isArray(newAttribution.sources) ? newAttribution.sources : null;
  if (oldAttribution && newAttribution && oldSources && newSources) {
    const sources = oldSources.slice();
    for (let i = 0; i < newSources.length; i++) {
      const oldSource = record(oldSources[i]);
      const newSource = record(newSources[i]);
      sources[i] = oldSource && newSource ? { ...oldSource, ...newSource } : newSources[i];
    }
    merged.attribution = { ...oldAttribution, ...newAttribution, sources };
  }
  return merged;
}

/** Managed fields for which frontmatter is the human source of truth: an
 *  explicit frontmatter value overrides the last-sealed payload on re-seal.
 *  Deliberately excludes `created_date` (must stay stable across reseals),
 *  `quarantine_status` (action-managed via promote — a stale frontmatter value
 *  must never silently revert a promotion), and `privacy_level` (a stale/typo'd
 *  frontmatter value must never relax the sealed privacy posture and re-enable
 *  body embedding for `restricted` content — change it deliberately via the save
 *  prompt). */
export const FRONTMATTER_DESCRIPTIVE = ["title", "summary", "content_type", "license"] as const;

/** From a note's raw frontmatter, the descriptive fields the user has explicitly
 *  and *validly* set — the overlay that overrides the last-sealed payload on
 *  re-seal. `content_type` must be one of `validContentTypes`; a typo is dropped
 *  so it can never overwrite a good carried value. (Takes the vocab as an
 *  argument so this module stays free of the settings/Obsidian imports.) */
export function descriptiveFrontmatter(
  fm: Record<string, unknown>,
  validContentTypes: readonly string[],
): Partial<SealFields> {
  const out: Record<string, unknown> = {};
  for (const k of FRONTMATTER_DESCRIPTIVE) {
    const v = fm[k];
    if (typeof v !== "string" || !v.trim()) continue;
    if (k === "content_type" && !validContentTypes.includes(v)) continue;
    out[k] = v;
  }
  return out;
}

/** Whether a self-contained body snapshot may be embedded, given the setting and
 *  the resolved privacy level. Fail-closed: only the recognized non-restricted
 *  levels ever embed, so an unrecognized/typo'd level is treated as unsafe and
 *  `restricted` content is never double-embedded. */
export function mayEmbedBody(enabled: boolean, privacyLevel: unknown): boolean {
  return enabled && (privacyLevel === "public" || privacyLevel === "internal" || privacyLevel === "sensitive");
}

/**
 * Resolve the fields for a (re)seal by precedence, low → high:
 *   1. `defaults`    — settings/frontmatter fallback that drives a brand-new seal,
 *   2. `carried`     — the last-sealed payload: stable dates, trust posture, and
 *                      every opaque/extension/context field survive the re-seal,
 *   3. `frontmatter` — explicit frontmatter edits to descriptive fields
 *                      (the caller passes only FRONTMATTER_DESCRIPTIVE keys), and
 *   4. `overrides`   — a deliberate caller action (save prompt, promote, reseal).
 * Later layers win. `overrides` attribution is source-merged onto the carried
 * attribution (via mergePayloadFields) so per-source metadata is never shed.
 */
export function resolveSealFields(
  defaults: SealFields,
  carried: Partial<SealFields>,
  frontmatter: Partial<SealFields>,
  overrides: Partial<SealFields>,
): SealFields {
  const base = { ...defaults, ...carried, ...frontmatter };
  return mergePayloadFields(base, overrides) as SealFields;
}

/** Create a protocol-shaped lineage receipt. */
export function parentReceipt(
  payloadHash: string,
  relationship: string,
  title?: string,
): Record<string, string> {
  return {
    payload_hash: payloadHash,
    relationship,
    ...(title ? { title } : {}),
  };
}

/**
 * Fields to carry from a note's existing intact seal into a fresh seal: every
 * non-recomputed payload field, so opaque/extension/fidelity/consent/attribution
 * context survives a re-seal. Returns `{}` for a note with no seal, or one whose
 * seal is not intact (verified / body-modified) — never launder a broken or
 * tampered payload into a new seal.
 */
export async function carriedFields(raw: string): Promise<Partial<SealFields>> {
  if (!raw.includes(KNOBE_BEGIN_B64)) return {};
  const r = await verify(raw);
  if (r.state !== "verified" && r.state !== "verified-body-modified") return {};
  return mergePayloadFields(r.payload ?? {}, {});
}

/** True when sealing `raw` would replace a payload block the verifier cannot
 *  read. carriedFields() has nothing to carry from such a block, so a new seal
 *  would drop its lineage, attribution and extension fields. Callers refuse. */
export async function wouldReplaceUnreadableSeal(raw: string): Promise<boolean> {
  if (!splitNote(raw).droppedSeal) return false;
  return (await verify(raw)).state === "unreadable";
}

/** Split a note into its YAML frontmatter and body, dropping any existing seal.
 *  `droppedSeal` says whether there was one to drop. */
export function splitNote(raw: string): { frontmatter: string; body: string; droppedSeal: boolean } {
  let frontmatter = "";
  let rest = raw;
  const fm = raw.match(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/);
  if (fm) {
    frontmatter = fm[0].replace(/\r?\n$/, "");
    rest = raw.slice(fm[0].length);
  }
  const body = stripTrailingBlock(rest);
  return { frontmatter, body, droppedSeal: body !== rest };
}

function toBase64Utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const bin = Array.from(bytes, (b) => String.fromCharCode(b)).join("");
  return btoa(bin);
}

/**
 * Produce a complete sealed .knobe.md string from frontmatter + body + fields.
 * Deterministic for fixed inputs, which is what makes re-seal-on-save loop-safe.
 */
export interface SealOptions {
  /** Embed a sealed copy of the body (ext_body_snapshot) for self-contained
   *  restore. Doubles the body and spreads content — off by default; the caller
   *  must not enable it for privacy-sensitive material. */
  embedBody?: boolean;
}

/** Thrown by sealKnobe() when a payload key or text value holds a code point
 *  that this runtime's Unicode tables leave unassigned. NFC of such text can
 *  change in a later Unicode version, so verifiers could disagree about the
 *  payload hash (KnobeOne/knobe-protocol issue #33). Same rule as the
 *  assertAssigned() check in the protocol's knobe-core.js. */
export class UnassignedCodePointError extends Error {
  /** The code point as U+XXXX. */
  readonly codePoint: string;
  constructor(codePoint: string) {
    super(`the payload contains ${codePoint}, which this Unicode version leaves unassigned`);
    this.name = "UnassignedCodePointError";
    this.codePoint = codePoint;
  }
}

const UNASSIGNED = /\p{Cn}/u;

function assertAssigned(value: unknown): void {
  if (typeof value === "string") {
    const m = UNASSIGNED.exec(value);
    if (!m) return;
    const hex = (m[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    throw new UnassignedCodePointError(`U+${hex}`);
  }
  if (Array.isArray(value)) {
    for (const v of value) assertAssigned(v);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      assertAssigned(k);
      assertAssigned(v);
    }
  }
}

export async function sealKnobe(
  frontmatter: string, body: string, fields: SealFields, opts: SealOptions = {},
): Promise<string> {
  const trimmedBody = body.trim();
  const payload: Record<string, unknown> = { spec_version: "1.0", ...fields };
  // Blank/undefined instruction sets are never sealed — callers pass
  // `instructions: undefined` to mean "removed" (see detailsToOverrides).
  if (typeof payload.instructions !== "string" || !payload.instructions.trim()) {
    delete payload.instructions;
  }
  if (opts.embedBody) payload.ext_body_snapshot = trimmedBody;
  assertAssigned(payload);
  payload.body_hash = await bodyHashOf(trimmedBody);
  payload.payload_hash = await payloadHashOf(payload);
  const b64 = toBase64Utf8(JSON.stringify(payload)).replace(/(.{76})/g, "$1\n");
  const bodySection = trimmedBody ? `\n\n${trimmedBody}` : "";
  return `${frontmatter.trim()}${bodySection}\n\n${BEGIN}\n${b64}\n${END}\n`;
}
