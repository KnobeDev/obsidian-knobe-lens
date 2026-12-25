/**
 * lens-core.ts — KNOBE Protocol v1 verifier.
 *
 * A faithful TypeScript port of the reference verifier lens.py (knobe.org/lens.py),
 * in step with lens.py as it stands in KnobeOne/knobe-protocol PR #52 (249b1a9):
 * PR #11 hostile input, PR #12 and ERRATA E12, the display escaping of safe(),
 * and the rulings E13 (the frontmatter's spec_version), E14 (locating the body)
 * and E15 (CRLF line endings at the BEGIN marker). Every verdict, hash, reason
 * and conformance issue is gated against lens.py's own output on the published
 * vectors (test/lens-core.test.ts) and on a battery of crafted files
 * (test/lens-parity.test.ts).
 *
 * Integrity, not truth: a `verified` status proves only that the sealed payload
 * is byte-intact. It does not prove the content is true, safe, or appropriate.
 *
 * Canonical hash rule (spec §5): decode the payload JSON, drop payload_hash,
 * NFC-normalize all keys and string values recursively, serialize with keys
 * sorted (by code point), no whitespace, arrays in order, literal UTF-8, SHA-256.
 */

import {
  PyFloat, PyValue, PyDict, isDict, pyTypeName, pyTruthy, pyStrRepr, pyRepr, pyStr, toPlain,
  hex, DuplicateKeyError, NonJSONConstantError, parseStrictJson, canonical,
} from "./pyjson";

/** "not-v1": a recognized KNOBE serialization that is not KNOBE Protocol v1 (the
 *  KNOBE.AI 0.1 HTML envelope). Never a v1 verdict: see `otherFormat`. */
export type Status = "verified" | "verified-body-modified" | "failed" | "unreadable" | "not-v1";
/** "not-assessed": the object is not KNOBE v1, so v1 conformance does not apply. */
export type Conformance = "valid" | "warnings" | "invalid" | "not-assessed";
export type BodyVerified = "yes" | "modified" | "omitted";

export interface LensResult {
  state: Status;
  computed: string | null;
  /** The sealed payload_hash: the string itself, "" when absent, null when the
   *  payload has none to report (unreadable, or JSON null). Any other JSON value
   *  is given as Python's str() of it, as lens.py prints it. Raw payload text:
   *  pass it through safe() before display. */
  stored: string | null;
  payload: Record<string, unknown> | null;
  missing: string[];
  body: "match" | "mismatch" | null;
  bodyVerified: BodyVerified;
  conformance: Conformance;
  /** lens.py's issue text. Parts may quote payload keys: display through safe(). */
  conformanceIssues: string[];
  multipleBlocks: boolean;
  blockCount: number;
  reason: string | null;
  /** Present only when state is "not-v1": what the other format's own check found. */
  otherFormat?: OtherFormatCheck;
}

/** The check a non-v1 format declares for itself. It is not a KNOBE v1 result:
 *  a KNOBE.AI 0.1 hash covers only the fields the file lists, and its join is not
 *  prefix-free. */
export interface OtherFormatCheck {
  /** e.g. "KNOBE.AI 0.1", from the envelope's own knobe_version (escaped). */
  format: string;
  /** Whether the file's hash matches the fields it lists; null when not checked. */
  hashMatches: boolean | null;
  /** Field names the file lists for its hash (integrity.claim_fields). Raw
   *  payload text: display through safe(). */
  coveredFields: string[];
}

// A v1 lens must not guess how another protocol version is canonicalized or
// interpreted. Version gating happens before hashing, matching reference lens.py.
const SUPPORTED_SPEC_VERSIONS = new Set<string>(["1.0"]);

export const REQUIRED = ["spec_version", "title", "summary", "content_type", "created_date",
  "license", "privacy_level", "quarantine_status", "attribution", "payload_hash"];

const STRING_FIELDS = ["spec_version", "title", "summary", "content_type", "created_date",
  "license", "privacy_level", "quarantine_status"];

export const CANONICAL_VOCAB: Record<string, Set<string>> = {
  content_type: new Set(["original", "synthesis", "adaptation", "compression",
    "annotation", "seed", "collection", "translation"]),
  quarantine_status: new Set(["quarantine", "trusted", "rejected"]),
  privacy_level: new Set(["public", "internal", "sensitive", "restricted"]),
  identity_status: new Set(["declared", "signed"]),
};

// ASCII digits and hex only, nothing following (ERRATA E12).
const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const HEX64 = /^[0-9a-f]{64}$/;

// Upper bound on the note size we'll attempt to verify (1 MB). Sealed KNOBE
// notes are tens of KB; this caps the work a single note can ask of the UI thread.
const MAX_RAW_BYTES = 1_000_000;

// Canonical block markers. The verifier ONLY treats the B64 form as sealed.
export const KNOBE_BEGIN_B64 = "-----BEGIN KNOBE B64-----";
export const KNOBE_END_B64 = "-----END KNOBE B64-----";

// Legacy/non-B64 marker (older or newer spec variants). Detected ONLY to surface
// such objects in the dashboard with a reason, never accepted as a sealed block.
const BARE_BEGIN = "-----BEGIN KNOBE B-----";
const BARE_END = "-----END KNOBE B-----";

/** lens.py _begin_marker_eol(): the line ending BEGIN marker lines are read
 *  with. A bare LF if any line of the file is the marker text followed by LF
 *  with no CR before it, otherwise CRLF (ERRATA E15). Lines are found by LF, so
 *  a file that uses CR alone as its line ending has no marker line in either form. */
function beginMarkerEol(raw: string, begin: string): "\n" | "\r\n" {
  const lfLine = begin + "\n";
  return raw.startsWith(lfLine) || raw.includes("\n" + lfLine) ? "\n" : "\r\n";
}

/** Every block, as lens.py's
 *  re.findall(r'(?:^|\n)' + begin + eol + r'(.*?)\n' + end, raw, re.DOTALL).
 *  Plain string searches, each starting where the last one stopped, so a file of
 *  BEGIN marker lines with no END marker is scanned once, not once per line. */
function findBlocks(raw: string, begin: string, end: string, eol: string): string[] {
  const open = begin + eol;
  const close = "\n" + end;
  const blocks: string[] = [];
  let pos = 0;
  for (;;) {
    let content: number;
    if (pos === 0 && raw.startsWith(open)) content = open.length;
    else {
      const at = raw.indexOf("\n" + open, pos);
      if (at === -1) break;
      content = at + 1 + open.length;
    }
    const stop = raw.indexOf(close, content);
    if (stop === -1) break; // no END marker after this BEGIN line, so none after a later one
    blocks.push(raw.slice(content, stop));
    pos = stop + close.length;
  }
  return blocks;
}

// KNOBE.AI HTML-comment envelope (knobe_version 0.1): a JSON payload inside a
// <script> tag, delimited by HTML comments, with a self-describing integrity
// block. A second, fully distinct serialization from the PEM/B64 format above;
// extracted with linear scans (see extractHtmlPayloadJson), not a lazy regex.
// The only claim-fields canonicalization this verifier implements. Per the
// format's self-description: SHA-256 over the claim_fields VALUES, in the listed
// order, joined by this separator, UTF-8, no trailing separator.
const CLAIM_JOIN_METHOD = "claim-fields-join-v0.1";
const CLAIM_JOIN_SEP = "\n---\n";

// Cheap prefilter for "could this note contain a KNOBE object?" — matches the
// canonical B64 marker, the bare-B legacy variant, AND the 0.1 HTML envelope, so
// every KNOBE serialization is SURFACED (visible in the dashboard) rather than
// silently skipped. Intentionally more lenient than the per-format verifiers:
// lenient for discovery, strict for verification. Shared by scanner and plugin.
const KNOBE_MARKER_RE = /-----BEGIN KNOBE B(?:64)?-----|<!--\s*KNOBE_PAYLOAD_START\s*-->/;
export const hasKnobeMarker = (raw: string): boolean => KNOBE_MARKER_RE.test(raw);

/** The text before the last BEGIN marker line, read with the file's marker
 *  line ending; "" when no line before the marker exists (a block at offset 0). */
function textBeforeLastMarker(raw: string): string | null {
  const idx = raw.lastIndexOf("\n" + KNOBE_BEGIN_B64 + beginMarkerEol(raw, KNOBE_BEGIN_B64));
  return idx === -1 ? null : raw.slice(0, idx);
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);

/**
 * Render a (possibly payload-derived) value safely for display: escape C0/C1
 * control characters and DEL (so a crafted string cannot spoof a report or
 * inject terminal escape sequences), bidi overrides and isolates and line and
 * paragraph separators (U+202A-202E, U+2066-2069, U+2028/2029, which can
 * visually reorder text), and unpaired surrogates (which have no UTF-8 form).
 * Port of lens.py safe() with the pending upstream display-escaping fix, and of
 * knobe-core.js safe(). `limit` counts code points, as Python's len() does;
 * null keeps the whole text. Non-strings are shown as JSON.
 */
export function safe(value: unknown, limit: number | null = 300): string {
  if (typeof value !== "string") {
    let s: string | undefined;
    try { s = JSON.stringify(value); } catch { /* BigInt or a cycle */ }
    return safe(s ?? String(typeof value === "bigint" ? value : typeof value), limit);
  }
  const out: string[] = [];
  for (const ch of value) {
    const o = ch.codePointAt(0) as number;
    if (o < 0x20 || o === 0x7f || (o >= 0x80 && o <= 0x9f)) out.push("\\x" + hex(o, 2));
    else if ((o >= 0x202a && o <= 0x202e) || (o >= 0x2066 && o <= 0x2069) || o === 0x2028
      || o === 0x2029 || (o >= 0xd800 && o <= 0xdfff)) out.push("\\u" + hex(o, 4));
    else out.push(ch);
  }
  return limit !== null && out.length > limit ? out.slice(0, limit).join("") + "…" : out.join("");
}

/** Multi-line payload text for display: safe() on each line, line breaks kept,
 *  nothing cut. For panes that show a whole value (a summary, a JSON dump). */
export const safeLines = (text: string): string => text.split("\n").map((l) => safe(l, null)).join("\n");

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** lens.py: base64.b64decode(re.sub(r"[ \t\r\n]", "", block), validate=True).
 *  Only ASCII space, tab, CR and LF may wrap a block (ERRATA E12). */
function decodeBase64Strict(b64: string): Uint8Array {
  const compact = b64.replace(/[ \t\r\n]+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error("invalid base64");
  }
  const bin = atob(compact);
  const bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  return bytes;
}

/** Strict UTF-8, keeping a leading BOM (which then fails the JSON parse, as in
 *  lens.py) rather than silently dropping it. */
const decodeUtf8 = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

/* ---- body normalization (spec, optional body_hash) ---- */

// Python's str.isspace() set, which str.strip() and re's \s use. It differs from
// JS trim() and \s: it has U+001C-001F and U+0085, and lacks U+FEFF.
const PY_SPACE = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85,
  0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
  0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]);

function pyStrip(s: string): string {
  let a = 0, b = s.length;
  while (a < b && PY_SPACE.has(s.charCodeAt(a))) a++;
  while (b > a && PY_SPACE.has(s.charCodeAt(b - 1))) b--;
  return s.slice(a, b);
}

/** s without the characters of `chars` at its end: Python's s.rstrip(chars).
 *  A loop, because an end-anchored expression such as /\r+$/ retries from every
 *  character of a long run that does not reach the end of the string. */
function rstripChars(s: string, chars: string): string {
  let b = s.length;
  while (b > 0 && chars.includes(s[b - 1])) b--;
  return b === s.length ? s : s.slice(0, b);
}

/** Python's s.strip(chars). */
function stripChars(s: string, chars: string): string {
  const t = rstripChars(s, chars);
  let a = 0;
  while (a < t.length && chars.includes(t[a])) a++;
  return a === 0 ? t : t.slice(a);
}

function normalizeBody(text: string): string {
  const lf = pyStrip(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return lf.split("\n").map((line) => rstripChars(line, " \t")).join("\n");
}

const BOM = "\ufeff";
const DELIMITER = "---";
// The only whitespace the frontmatter's spec_version line allows (ERRATA E13).
const YAML_BLANK = " \t";
const SPEC_VERSION_KEYS = ["spec_version", '"spec_version"', "'spec_version'"];

/** lens.py _find_body_start(): the offset just after the closing '---' line, or
 *  null when `pre` does not open with a '---' line. One leading U+FEFF is skipped
 *  and trailing CRs on the delimiter lines are ignored, the same test
 *  parseFrontmatter applies (ERRATA E14). */
function findBodyStart(pre: string): number | null {
  const off = pre.startsWith(BOM) ? 1 : 0;
  const nl0 = pre.indexOf("\n", off);
  if (nl0 === -1 || rstripChars(pre.slice(off, nl0), "\r") !== DELIMITER) return null;
  let idx = nl0 + 1;
  for (;;) {
    const nl = pre.indexOf("\n", idx);
    const line = nl !== -1 ? pre.slice(idx, nl) : pre.slice(idx);
    if (rstripChars(line, "\r") === DELIMITER) return nl !== -1 ? nl + 1 : pre.length;
    if (nl === -1) return null;
    idx = nl + 1;
  }
}

/** One frontmatter line read as lens.py reads it:
 *  re.match(r'[ \t]*(?:spec_version|"spec_version"|\'spec_version\')[ \t]*:', line),
 *  then the rest of the line with spaces and tabs trimmed and every quote
 *  character at either end removed. null when the line does not carry the key,
 *  or when that value is empty or only spaces and tabs: such a line is not the
 *  declaration (ERRATA E13). */
function specVersionLine(line: string): string | null {
  let rest = stripLeft(line);
  const key = SPEC_VERSION_KEYS.find((k) => rest.startsWith(k));
  if (key === undefined) return null;
  rest = stripLeft(rest.slice(key.length));
  if (!rest.startsWith(":")) return null;
  const value = stripChars(stripChars(rest.slice(1), YAML_BLANK), "\"'");
  return stripChars(value, YAML_BLANK) === "" ? null : value;
}

function stripLeft(s: string): string {
  let a = 0;
  while (a < s.length && YAML_BLANK.includes(s[a])) a++;
  return s.slice(a);
}

/** lens.py parse_frontmatter(): ok only when, after one optional leading U+FEFF,
 *  the first line is exactly '---' (trailing CRs ignored) and a later line is
 *  exactly '---'. spec is the value of the first spec_version line before the
 *  closing line that has a non-empty value, or null. */
function parseFrontmatter(raw: string): { ok: boolean; spec: string | null; reason: string | null } {
  const lines = (raw.startsWith(BOM) ? raw.slice(1) : raw).split("\n");
  if (rstripChars(lines[0], "\r") !== DELIMITER) {
    return { ok: false, spec: null, reason: "missing opening '---' frontmatter delimiter" };
  }
  let spec: string | null = null;
  for (let k = 1; k < lines.length; k++) {
    const ln = rstripChars(lines[k], "\r");
    if (ln === DELIMITER) return { ok: true, spec, reason: null };
    if (spec === null) spec = specVersionLine(ln);
  }
  return { ok: false, spec, reason: "missing closing '---' frontmatter delimiter" };
}

/* ---- structural scans (ports of lens.py's, on the parsed payload) ---- */

function hasLoneSurrogate(x: PyValue | string): boolean {
  if (typeof x === "string") {
    for (let k = 0; k < x.length; k++) {
      const c = x.charCodeAt(k);
      if (c >= 0xd800 && c <= 0xdbff) {
        const d = x.charCodeAt(k + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { k++; continue; }
        return true;
      }
      if (c >= 0xdc00 && c <= 0xdfff) return true;
    }
    return false;
  }
  if (Array.isArray(x)) return x.some(hasLoneSurrogate);
  if (isDict(x)) for (const [k, v] of x) if (hasLoneSurrogate(k) || hasLoneSurrogate(v)) return true;
  return false;
}

// Both scans append to one list as they walk: spreading a child's results into
// push() runs out of call stack on an array of some 130,000 numbers.
function findNfcCollisions(x: PyValue, path = "", out: string[] = []): string[] {
  if (isDict(x)) {
    const normToOrig = new Map<string, string>();
    for (const k of x.keys()) {
      const nk = k.normalize("NFC");
      const prior = normToOrig.get(nk);
      if (prior !== undefined && prior !== k) {
        out.push(`${pyStrRepr(path ? `${path}.${k}` : k)} collides with ${pyStrRepr(prior)} under NFC`);
      } else if (prior === undefined) normToOrig.set(nk, k);
    }
    for (const [k, v] of x) findNfcCollisions(v, path ? `${path}.${k}` : k, out);
  } else if (Array.isArray(x)) {
    x.forEach((v, idx) => findNfcCollisions(v, `${path}[${idx}]`, out));
  }
  return out;
}

function findNumericPaths(x: PyValue, path = "", out: string[] = []): string[] {
  if (typeof x === "number" || typeof x === "bigint" || x instanceof PyFloat) out.push(path);
  else if (Array.isArray(x)) x.forEach((v, idx) => findNumericPaths(v, `${path}[${idx}]`, out));
  else if (isDict(x)) for (const [k, v] of x) findNumericPaths(v, path ? `${path}.${k}` : k, out);
  return out;
}

/** datetime.date.fromisoformat() on an ISO_DATE-shaped string. */
function isRealCalendarDate(s: string): boolean {
  const y = +s.slice(0, 4), mo = +s.slice(5, 7), d = +s.slice(8, 10);
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
}

/** lens.py check_conformance(), in its order and wording. */
function checkConformance(
  payload: PyDict, missing: string[],
  fmOk: boolean, fmReason: string | null, fmSpec: string | null, blockCount: number,
): { level: Conformance; issues: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const get = (k: string): PyValue | null => (payload.has(k) ? (payload.get(k) as PyValue) : null);

  if (!fmOk) {
    errors.push(`YAML frontmatter missing or malformed: ${fmReason}`);
  } else if (fmSpec === null) {
    // E13: spec §3.1 requires the frontmatter to declare spec_version. One
    // issue, and no E5 mismatch warning on top.
    errors.push("YAML frontmatter does not declare spec_version (spec §3.1)");
  } else {
    const sv = get("spec_version");
    if (typeof sv === "string" && fmSpec !== sv) {
      warnings.push(`frontmatter spec_version ${pyStrRepr(fmSpec)} does not match sealed payload spec_version ${pyStrRepr(sv)}`);
    }
  }

  for (const mm of missing) errors.push(`required field missing: ${mm}`);

  for (const field of STRING_FIELDS) {
    const v = get(field);
    if (payload.has(field) && typeof v !== "string") {
      errors.push(`required field ${field} must be a string, got ${pyTypeName(v)}`);
    }
  }

  const att = get("attribution");
  if (att !== null) {
    if (!isDict(att)) errors.push(`attribution must be an object, got ${pyTypeName(att)}`);
    else {
      const src = att.has("sources") ? (att.get("sources") as PyValue) : null;
      if (src !== null && !Array.isArray(src)) errors.push(`attribution.sources must be an array, got ${pyTypeName(src)}`);
      else if (Array.isArray(src) && src.length === 0) errors.push("attribution.sources must be a non-empty array");
    }
  }

  const ph = get("payload_hash");
  if (ph !== null && !(typeof ph === "string" && HEX64.test(ph))) errors.push("payload_hash format invalid (must be 64 lowercase hex)");
  const bh = get("body_hash");
  if (bh !== null && !(typeof bh === "string" && HEX64.test(bh))) errors.push("body_hash format invalid (must be 64 lowercase hex)");

  const cd = get("created_date");
  if (cd !== null) {
    if (!(typeof cd === "string" && ISO_DATE.test(cd))) errors.push(`created_date is not in YYYY-MM-DD form: ${pyRepr(cd)}`);
    else if (!isRealCalendarDate(cd)) errors.push(`created_date is not a real calendar date: ${pyRepr(cd)}`);
  }

  const scan: PyDict = new Map([...payload].filter(([k]) => k !== "payload_hash"));
  const nums = findNumericPaths(scan);
  if (nums.length) {
    const shown = nums.length <= 5 ? nums : [...nums.slice(0, 5), "..."];
    errors.push(`bare numeric value(s) in payload (spec §5 requires strings): ${shown.join(", ")}`);
  }

  const parents = get("parents");
  (Array.isArray(parents) ? parents : []).forEach((p, idx) => {
    if (isDict(p) && p.has("payload_hash")) {
      const pph = p.get("payload_hash");
      if (typeof pph !== "string" || !HEX64.test(pph)) errors.push(`parents[${idx}].payload_hash format invalid (must be 64 lowercase hex)`);
    }
  });

  if (blockCount > 1) warnings.push(`multiple payload blocks present (${blockCount}); evaluated block ${blockCount} of ${blockCount} per spec §3.3`);

  for (const field of Object.keys(CANONICAL_VOCAB)) {
    const v = get(field);
    if (typeof v !== "string" || CANONICAL_VOCAB[field].has(v)) continue;
    if (!v.includes(":") && !v.startsWith("ext-")) {
      warnings.push(`${field}: ${pyStrRepr(v)} is a custom vocabulary value without namespace prefix (recommend 'ext-' or 'domain:' per §8)`);
    }
  }

  if (errors.length) return { level: "invalid", issues: [...errors, ...warnings] };
  if (warnings.length) return { level: "warnings", issues: warnings };
  return { level: "valid", issues: [] };
}

function unreadable(reason: string, blockCount: number, payload: Record<string, unknown> | null = null,
  issues: string[] = [reason]): LensResult {
  return {
    state: "unreadable", computed: null, stored: null, payload, missing: [],
    body: null, bodyVerified: "omitted", conformance: "invalid", conformanceIssues: issues,
    multipleBlocks: blockCount > 1, blockCount, reason,
  };
}

/* ---- reusable primitives (shared with the sealer, so seal == verify) ---- */

/** Canonical payload hash (spec §5), computed over the payload minus payload_hash. */
export async function payloadHashOf(payload: Record<string, unknown>): Promise<string> {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(payload)) if (k !== "payload_hash") obj[k] = payload[k];
  return sha256Hex(canonical(obj));
}

/** Normalized body hash (optional body_hash field). With applyNfc, additionally
 *  NFC-normalizes after body normalization — used by the break inspector to test
 *  the "benign server normalization" hypothesis. Body hashing itself never
 *  applies NFC, so default is false (matches the verifier and sealer). */
export async function bodyHashOf(bodyText: string, applyNfc = false): Promise<string> {
  const norm = normalizeBody(bodyText);
  return sha256Hex(applyNfc ? norm.normalize("NFC") : norm);
}

/** Extract the body text the verifier hashes: between the frontmatter close and
 *  the last payload marker. Returns null when not extractable. */
export function extractBodyText(raw: string): string | null {
  const pre = textBeforeLastMarker(raw);
  if (pre === null) return null;
  const start = findBodyStart(pre);
  return start === null ? null : pre.slice(start);
}

/** Parse JSON strictly into plain values (null-prototype objects, numbers). */
function parsePlainJson(text: string): unknown {
  return toPlain(parseStrictJson(text));
}

/* ---- KNOBE.AI HTML-comment envelope (knobe_version 0.1) ---- */

/** Compute the claim-fields-join-v0.1 hash, or an explanatory error.
 *
 *  SECURITY NOTE: the v0.1 join is NOT prefix-free — values are concatenated with
 *  a plain separator and the field NAMES are not part of the preimage. A value
 *  containing the separator could let two structurally different payloads hash
 *  identically (separator injection). We implement the scheme but refuse to
 *  compare hashes when any value contains the separator, since the preimage is
 *  then ambiguous. Even a match is never reported as a KNOBE v1 verdict.
 *  (Reported upstream: v0.2 should length-prefix or include field names.)
 *  `claim_fields` lists names; values are read from the sibling top-level
 *  `fields` map, per the format. The preimage is capped at MAX_RAW_BYTES
 *  characters: listing each field once cannot exceed the file itself, and a
 *  name listed thousands of times would otherwise build a string of gigabytes. */
type HashResult = { hash: string } | { error: string };
async function claimFieldsJoinHash(payload: Record<string, unknown>): Promise<HashResult> {
  const integ = payload.integrity;
  if (!isObj(integ) || !Array.isArray(integ.claim_fields)) return { error: "integrity.claim_fields is missing" };
  const fields = payload.fields;
  if (!isObj(fields)) return { error: "the fields object is missing" };
  const values: string[] = [];
  let preimageLength = 0;
  for (const name of integ.claim_fields) {
    if (typeof name !== "string") return { error: "claim_fields contains a non-string name" };
    const v = fields[name];
    if (typeof v !== "string") return { error: `claim field '${safe(name)}' is missing or not a string` };
    if (v.includes(CLAIM_JOIN_SEP)) return { error: `claim field '${safe(name)}' contains the join separator, so the preimage is ambiguous` };
    preimageLength += v.length + CLAIM_JOIN_SEP.length;
    if (preimageLength > MAX_RAW_BYTES) {
      return { error: `the listed fields add up to more than ${MAX_RAW_BYTES} characters, more than the file can hold` };
    }
    values.push(v);
  }
  return { hash: await sha256Hex(values.join(CLAIM_JOIN_SEP)) };
}

/** Extract the JSON text from the 0.1 HTML-comment envelope using linear scans
 *  (no lazy-wildcard regex over the whole file — avoids O(n^2) backtracking on
 *  adversarial input). Returns null when the delimiters aren't both present. */
function extractHtmlPayloadJson(raw: string): string | null {
  const startTok = raw.indexOf("KNOBE_PAYLOAD_START");
  if (startTok < 0) return null;
  const afterStart = raw.indexOf("-->", startTok);
  if (afterStart < 0) return null;
  const endTok = raw.indexOf("KNOBE_PAYLOAD_END", afterStart);
  if (endTok < 0) return null;
  const beforeEnd = raw.lastIndexOf("<!--", endTok);
  if (beforeEnd < 0 || beforeEnd <= afterStart) return null;
  const between = raw.slice(afterStart + 3, beforeEnd);
  return (scriptContent(between) ?? between).trim();
}

/** Index of `needle` (lower-case ASCII) in `text` at or after `from`, ASCII
 *  letters compared without case; -1 when absent. */
function indexOfIgnoringAsciiCase(text: string, needle: string, from: number): number {
  const lower = (c: number) => (c >= 0x41 && c <= 0x5a ? c + 0x20 : c);
  for (let i = from; i + needle.length <= text.length; i++) {
    let k = 0;
    while (k < needle.length && lower(text.charCodeAt(i + k)) === needle.charCodeAt(k)) k++;
    if (k === needle.length) return i;
  }
  return -1;
}

/** The first group of /<script[^>]*>([\s\S]*?)<\/script>/i, or null, found with
 *  plain searches. Only the first "<script" can open a match: a later one has
 *  no ">" or "</script>" after it that the first lacks. */
function scriptContent(text: string): string | null {
  const open = indexOfIgnoringAsciiCase(text, "<script", 0);
  if (open === -1) return null;
  const tagEnd = text.indexOf(">", open + "<script".length);
  if (tagEnd === -1) return null;
  const close = indexOfIgnoringAsciiCase(text, "</script>", tagEnd + 1);
  return close === -1 ? null : text.slice(tagEnd + 1, close);
}

const NOT_V1_ISSUE = (format: string) =>
  `not a KNOBE Protocol v1 object (${format} envelope, no KNOBE B64 payload block); KNOBE v1 conformance was not assessed`;
// How many listed field names a reason spells out before summarizing the rest.
const MAX_NAMED_FIELDS = 10;

/** Display name for the envelope, from its own knobe_version when it has one. */
function otherFormatName(payload: Record<string, unknown> | null): string {
  const v = payload?.knobe_version;
  return typeof v === "string" && v.trim() ? `KNOBE.AI ${safe(v, 20)}` : "KNOBE.AI HTML envelope";
}

/** The listed field names, as given (non-strings dropped). */
function listedFields(payload: Record<string, unknown> | null): string[] {
  const integ = payload?.integrity;
  const names = isObj(integ) && Array.isArray(integ.claim_fields) ? integ.claim_fields : [];
  return names.filter((n): n is string => typeof n === "string");
}

function fieldList(names: string[]): string {
  const shown = names.slice(0, MAX_NAMED_FIELDS).map((n) => safe(n, 60)).join(", ");
  return names.length > MAX_NAMED_FIELDS ? `${shown}, and ${names.length - MAX_NAMED_FIELDS} more` : shown;
}

/** A result for a recognized non-v1 envelope. It never carries a v1 state or
 *  conformance level, whatever the envelope's own hash check found. */
function notV1(
  payload: Record<string, unknown> | null,
  check: { computed: string; stored: string } | { error: string },
): LensResult {
  const format = otherFormatName(payload);
  const coveredFields = listedFields(payload);
  const lead = `${format} file, not a KNOBE v1 result.`;
  let reason: string;
  let hashMatches: boolean | null = null;
  if ("error" in check) {
    reason = `${lead} Its hash could not be checked: ${check.error}.`;
  } else {
    hashMatches = check.computed === check.stored;
    const n = coveredFields.length;
    const what = `the ${n} field${n === 1 ? "" : "s"} the file lists`;
    // The caveat comes before the field list, so a report that cuts a long
    // reason short still keeps it.
    const listed = ` Listed: ${fieldList(coveredFields)}.`;
    reason = hashMatches
      ? `${lead} Its integrity.sha256 matches ${what}. Fields it does not list are not covered, and this hash scheme is not prefix-free.${listed}`
      : `${lead} Its integrity.sha256 does not match ${what}.${listed}`;
  }
  return {
    state: "not-v1",
    computed: "error" in check ? null : check.computed,
    stored: "error" in check ? null : check.stored,
    payload, missing: [], body: null, bodyVerified: "omitted",
    conformance: "not-assessed", conformanceIssues: [NOT_V1_ISSUE(format)],
    multipleBlocks: false, blockCount: 1, reason,
    otherFormat: { format, hashMatches, coveredFields },
  };
}

/** Check a KNOBE.AI 0.1 HTML-comment/script object. Self-describing: the payload
 *  declares its own canonicalization; we implement claim-fields-join-v0.1. The
 *  result is always "not-v1": that hash covers only the fields the file lists
 *  and its join is not prefix-free, so it is never shown as a KNOBE v1 verdict.
 *  A note whose delimiters are incomplete, or whose payload is not a JSON
 *  object, is not identifiable as KNOBE.AI and stays "unreadable". */
async function verifyHtmlEnvelope(raw: string): Promise<LensResult> {
  const json = extractHtmlPayloadJson(raw);
  if (json === null) return unreadable("KNOBE payload markers not found", 0);

  let parsed: PyValue;
  try {
    parsed = parseStrictJson(json);
  } catch {
    // Unparseable text between the markers may just be prose quoting them: it
    // is not identifiable as a KNOBE.AI object, so it stays unreadable.
    return unreadable("KNOBE payload could not be parsed", 1);
  }
  if (!isDict(parsed)) return unreadable("KNOBE payload is not a JSON object", 1);
  // UTF-8 encoding turns an unpaired surrogate into the bytes of U+FFFD, so two
  // different claims would share one hash: refuse, as the B64 path does.
  if (hasLoneSurrogate(parsed)) {
    return notV1(null, { error: "the payload contains characters that cannot be UTF-8 encoded (e.g. an unpaired surrogate)" });
  }
  const payload = toPlain(parsed) as Record<string, unknown>;

  const integ = isObj(payload.integrity) ? payload.integrity : null;
  const method = integ && isObj(integ.canonicalization) ? integ.canonicalization.method : undefined;
  if (method !== CLAIM_JOIN_METHOD) {
    return notV1(payload, { error: `unsupported KNOBE canonicalization '${typeof method === "string" ? safe(method) : "unknown"}'` });
  }

  const stored = integ && typeof integ.sha256 === "string" ? integ.sha256 : null;
  if (stored === null || !HEX64.test(stored)) {
    return notV1(payload, { error: "integrity.sha256 is missing or not 64 lowercase hex" });
  }
  const res = await claimFieldsJoinHash(payload);
  if ("error" in res) return notV1(payload, res);
  return notV1(payload, { computed: res.hash, stored });
}

/** Decode the last bare-B (non-B64) block's JSON payload, or null. Used only to
 *  surface unverifiable legacy/variant objects with a meaningful title/reason.
 *  Assumes the same base64 encoding as B64 blocks; a raw-JSON or otherwise-encoded
 *  variant returns null and the file surfaces as "no payload block found". */
function tryDecodeBareBlock(raw: string): Record<string, unknown> | null {
  const found = findBlocks(raw, BARE_BEGIN, BARE_END, beginMarkerEol(raw, BARE_BEGIN));
  if (found.length === 0) return null;
  const last = found[found.length - 1];
  try {
    const parsed = parsePlainJson(decodeUtf8(decodeBase64Strict(last)));
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/* ---- public entry point ---- */

export async function verify(raw: string): Promise<LensResult> {
  // A real sealed note is far under this size, so an oversized file is refused
  // rather than read.
  if (raw.length > MAX_RAW_BYTES) return unreadable("file too large to verify", 0);

  // A BEGIN marker line ends in a bare LF. Only a file with no such line has
  // its CRLF-ended BEGIN marker lines read instead (ERRATA E15).
  const blocks = findBlocks(raw, KNOBE_BEGIN_B64, KNOBE_END_B64, beginMarkerEol(raw, KNOBE_BEGIN_B64));
  if (blocks.length === 0) {
    // No PEM/B64 block. A KNOBE.AI 0.1 HTML-comment envelope is a separate
    // serialization with its own, weaker hash check — reported as "not-v1".
    if (raw.includes("KNOBE_PAYLOAD_START")) return verifyHtmlEnvelope(raw);
    // Otherwise: if a bare-B (legacy/variant) block is present, surface it as
    // unreadable with its declared spec_version and payload so the dashboard
    // shows the real title and reason instead of hiding the file.
    const bare = tryDecodeBareBlock(raw);
    if (bare) {
      const reason = typeof bare.payload_hash === "string"
        ? "legacy KNOBE block (non-B64 marker); re-seal this note to verify under the current format"
        : "KNOBE block has no payload_hash (unsealed/legacy); re-seal this note to verify";
      return unreadable(reason, 0, bare);
    }
    return unreadable("no payload block found", 0);
  }
  const n = blocks.length;

  // --- decode + parse the last block, rejecting ambiguous/illegal JSON ---
  let parsed: PyValue;
  try {
    parsed = parseStrictJson(decodeUtf8(decodeBase64Strict(blocks[n - 1])));
  } catch (e) {
    if (e instanceof DuplicateKeyError) return unreadable(`payload contains duplicate JSON key: ${safe(e.key)} (ambiguous; rejected)`, n);
    if (e instanceof NonJSONConstantError) return unreadable("payload contains a non-JSON numeric constant (NaN/Infinity); rejected", n);
    return unreadable("payload could not be decoded or parsed", n);
  }
  if (!isDict(parsed)) return unreadable(`payload is not a JSON object (got ${pyTypeName(parsed)})`, n);
  const payload = parsed;

  // Unpaired surrogates anywhere (payload_hash included) cannot be encoded for
  // hashing or display: reject before either.
  if (hasLoneSurrogate(payload)) {
    return unreadable("payload contains characters that cannot be UTF-8 encoded (e.g. an unpaired surrogate); rejected", n);
  }
  const plain = toPlain(payload) as Record<string, unknown>;

  const collisions = findNfcCollisions(payload);
  if (collisions.length) {
    return unreadable(`payload keys collide under NFC normalization: ${collisions.slice(0, 5).join("; ")}`, n, plain);
  }

  // Unsupported spec_version (any non-null value other than the string "1.0").
  const sv = payload.get("spec_version");
  if (sv !== undefined && sv !== null && !(typeof sv === "string" && SUPPORTED_SPEC_VERSIONS.has(sv))) {
    const shown = safe(pyStr(sv));
    return unreadable(`unsupported spec_version: ${shown}`, n, plain,
      [`unsupported spec_version: ${shown} (this verifier supports ${pyRepr([...SUPPORTED_SPEC_VERSIONS].sort())})`]);
  }

  // --- canonical hash (spec §5) ---
  const ph = payload.has("payload_hash") ? (payload.get("payload_hash") as PyValue) : "";
  const stored = ph === null ? null : pyStr(ph);
  const rest: PyDict = new Map([...payload].filter(([k]) => k !== "payload_hash"));
  const computed = await sha256Hex(canonical(rest));

  const missing = REQUIRED.filter((f) => !payload.has(f));
  const att = payload.get("attribution");
  if (payload.has("attribution") && !(isDict(att) && pyTruthy(att.get("sources")))) missing.push("attribution.sources");

  let state: Status = typeof ph === "string" && computed === ph ? "verified" : "failed";
  const fm = parseFrontmatter(raw);

  let body: "match" | "mismatch" | null = null;
  let bodyVerified: BodyVerified = "omitted";
  if (state === "verified" && payload.has("body_hash") && n === 1) {
    // A block at byte 0 has no marker line before it: no frontmatter, no body.
    const pre = textBeforeLastMarker(raw) ?? "";
    const bodyStart = findBodyStart(pre);
    if (bodyStart === null) {
      return unreadable("body_hash present but YAML frontmatter delimiters not found", n, plain);
    }
    const computedBody = await bodyHashOf(pre.slice(bodyStart));
    if (computedBody === payload.get("body_hash")) { body = "match"; bodyVerified = "yes"; }
    else { body = "mismatch"; bodyVerified = "modified"; state = "verified-body-modified"; }
  }

  const conf = checkConformance(payload, missing, fm.ok, fm.reason, fm.spec, n);

  return {
    state, computed, stored, payload: plain, missing, body, bodyVerified,
    conformance: conf.level, conformanceIssues: conf.issues,
    multipleBlocks: n > 1, blockCount: n, reason: null,
  };
}
