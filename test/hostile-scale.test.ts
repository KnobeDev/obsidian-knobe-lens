/**
 * Long runs must not slow the verifier or the sealer. Each input here once took
 * seconds, because a pattern anchored at the end of a line or of the text was
 * retried from every character of a run. The limit is generous: a linear scan
 * of these inputs takes a few milliseconds.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verify } from "../src/lens-core";
import { sealKnobe, splitNote, stripTrailingBlock, SealFields } from "../src/seal";

const LIMIT_MS = 500;
const RUN = 200_000;
const BEGIN = "-----BEGIN KNOBE B64-----";
const END = "-----END KNOBE B64-----";
const valid = readFileSync(join(process.cwd(), "test", "vectors", "full-valid.knobe.md"), "utf-8");
const FIELDS = { title: "t", license: "CC BY 4.0" } as unknown as SealFields;
const FM = '---\nspec_version: "1.0"\n---';

async function timed<T>(run: () => T | Promise<T>): Promise<{ ms: number; value: T }> {
  const start = performance.now();
  const value = await run();
  return { ms: performance.now() - start, value };
}

describe("verify stays fast on long runs", () => {
  const bodyAt = valid.indexOf("\n---\n", 4) + 5;
  const withBody = (extra: string) => valid.slice(0, bodyAt) + extra + valid.slice(bodyAt);
  const cases: Record<string, string> = {
    "BEGIN marker lines with no END marker": `${BEGIN}\n`.repeat(30_000),
    "CRLF BEGIN marker lines with no END marker": `${BEGIN}\r\n`.repeat(30_000),
    "legacy BEGIN marker lines with no END marker": "-----BEGIN KNOBE B-----\n".repeat(30_000),
    "carriage returns inside a frontmatter line": "---\n" + "\r".repeat(RUN) + "x\n" + valid.slice(4),
    "blank spec_version lines": "---\n" + "spec_version:\n".repeat(50_000) + valid.slice(4),
    "spaces inside a body line": withBody("\nA line" + " ".repeat(RUN) + "x\n"),
    "empty lines inside the body": withBody("\nA" + "\n".repeat(RUN) + "x\n"),
    "unclosed script tags in a KNOBE.AI 0.1 envelope":
      "<!-- KNOBE_PAYLOAD_START -->\n" + "<script".repeat(100_000) + "\n<!-- KNOBE_PAYLOAD_END -->",
    "script tags with no closing tag in a KNOBE.AI 0.1 envelope":
      "<!-- KNOBE_PAYLOAD_START -->\n" + "<script>".repeat(100_000) + "\n<!-- KNOBE_PAYLOAD_END -->",
  };
  for (const [name, raw] of Object.entries(cases)) {
    it(name, async () => {
      expect(raw.length).toBeLessThan(1_000_000); // under the verifier's size limit
      const { ms, value } = await timed(() => verify(raw));
      expect(value.reason).not.toBe("file too large to verify");
      expect(ms).toBeLessThan(LIMIT_MS);
    });
  }
});

describe("sealing stays fast on long runs", () => {
  const bodies: Record<string, string> = {
    "spaces inside a line": "A line" + " ".repeat(RUN) + "x\n",
    "empty lines between two lines": "A" + "\n".repeat(RUN) + "x\n",
    "carriage returns between two lines": "A" + "\r".repeat(RUN) + "x\n",
  };
  for (const [name, body] of Object.entries(bodies)) {
    it(name, async () => {
      const sealed = await timed(() => sealKnobe(FM, body, FIELDS));
      const checked = await timed(() => verify(sealed.value));
      const split = await timed(() => splitNote(sealed.value));
      expect(checked.value.state).toBe("verified");
      expect(checked.value.bodyVerified).toBe("yes");
      expect(split.value.body).not.toContain(BEGIN);
      expect(sealed.ms + checked.ms + split.ms).toBeLessThan(LIMIT_MS);
    });
  }

  it("a note with no block to strip", async () => {
    const { ms, value } = await timed(() => splitNote(FM + "\n" + "\n".repeat(RUN) + "x"));
    expect(value.body.endsWith("x")).toBe(true);
    expect(ms).toBeLessThan(LIMIT_MS);
  });
});

describe("a large payload", () => {
  it("an array of 200,000 numbers is reported, not thrown", async () => {
    const json = `{"a":[${"0,".repeat(199_999)}0]}`;
    const raw = `${FM}\n\n${BEGIN}\n${Buffer.from(json, "utf-8").toString("base64")}\n${END}\n`;
    const r = await verify(raw);
    expect(r.state).toBe("failed");
    expect(r.conformance).toBe("invalid");
  });
});

describe("stripTrailingBlock", () => {
  const block = `${BEGIN}\nAAAA\n${END}`;
  const cases: Array<[string, string, string]> = [
    ["strips the block and the line breaks before it", `Body\r\n\r\n${block}\n`, "Body"],
    ["allows any whitespace after the END marker", `Body\n${block} \t\r\n\u00a0`, "Body"],
    ["keeps an earlier block", `${block}\nBody\n\n${block}\n`, `${block}\nBody`],
    ["leaves text after the END marker alone", `Body\n${block}\nmore`, `Body\n${block}\nmore`],
    ["leaves a BEGIN marker with no END marker alone", `Body\n${BEGIN}\nAAAA\n`, `Body\n${BEGIN}\nAAAA\n`],
    ["leaves an END marker with no BEGIN marker alone", `Body\n${END}\n`, `Body\n${END}\n`],
    ["leaves markers that share their dashes alone", BEGIN + END.slice(5), BEGIN + END.slice(5)],
    ["leaves a note with no block alone", "Body\n", "Body\n"],
  ];
  for (const [name, input, want] of cases) {
    it(name, () => expect(stripTrailingBlock(input)).toBe(want));
  }
});
