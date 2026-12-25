import assert from "node:assert/strict";
import { test } from "node:test";

import { findingEntryLabel } from "./finding-entry.ts";

const said = { model: "m", severity: "P1", category: "bug", description: "d", impact: null, suggestion: null } as const;
const carried = { model: "m", runId: 1, headSha: "a", description: "d", impact: null, suggestion: null };

function label(over: Partial<Parameters<typeof findingEntryLabel>[0]>): string {
  return findingEntryLabel({ impact: "i", suggestion: "s", attributions: [said], carried: [], ...over });
}

test("入口行按有没有内容拼,最后一项前用「与」", () => {
  assert.equal(label({}), "全文、影响与建议");
  assert.equal(label({ suggestion: null }), "全文与影响");
  assert.equal(label({ impact: "" }), "全文与建议");
  assert.equal(label({ impact: null, suggestion: "" }), "全文与代码差异");
});

test("多于一个归属或有沿用的说法时写出原文条数,两者相加", () => {
  assert.equal(label({ attributions: [said, said, said] }), "全文、影响、建议与 3 个模型原文");
  assert.equal(label({ carried: [carried] }), "全文、影响、建议与 2 个模型原文");
  assert.equal(label({ attributions: [], carried: [carried] }), "全文、影响、建议与 1 个模型原文");
  assert.equal(
    label({ impact: null, suggestion: null, attributions: [said, said] }),
    "全文与 2 个模型原文",
  );
});
