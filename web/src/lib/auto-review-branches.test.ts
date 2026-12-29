import assert from "node:assert/strict";
import { test } from "node:test";

import {
  parseAutoReviewBranches,
  sameAutoReviewBranches,
  unknownBranches,
} from "./auto-review-branches.ts";

test("自动评审分支:任何空白都当分隔,去空行去重、保持先后", () => {
  assert.deepEqual(parseAutoReviewBranches(" dev \n\nrelease/*  master\ndev"), [
    "dev",
    "release/*",
    "master",
  ]);
  assert.deepEqual(parseAutoReviewBranches(" \n "), []);
});

test("自动评审分支:只差换行不算改动,所有分支与空清单不是同一份", () => {
  assert.equal(sameAutoReviewBranches("dev\n", "dev"), true);
  assert.equal(sameAutoReviewBranches("dev", "dev\nmaster"), false);
  assert.equal(sameAutoReviewBranches(null, null), true);
  assert.equal(sameAutoReviewBranches(null, ""), false);
});

test("自动评审分支:认出仓库里没有的分支,带通配的不算", () => {
  assert.deepEqual(unknownBranches(["dev", "dve", "release/*"], ["dev", "master"]), ["dve"]);
});
