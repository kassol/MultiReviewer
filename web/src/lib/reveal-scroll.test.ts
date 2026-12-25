import assert from "node:assert/strict";
import { test } from "node:test";

import { revealScrollLeft } from "./reveal-scroll.ts";

test("右边露不全时滚到它的末端对齐", () => {
  assert.equal(revealScrollLeft({ scrollLeft: 0, clientWidth: 300 }, { offsetLeft: 250, offsetWidth: 100 }), 50);
});

test("左边露不全时滚到它的起始边", () => {
  assert.equal(revealScrollLeft({ scrollLeft: 120, clientWidth: 300 }, { offsetLeft: 80, offsetWidth: 100 }), 80);
});

test("整个看得见时不动", () => {
  assert.equal(revealScrollLeft({ scrollLeft: 40, clientWidth: 300 }, { offsetLeft: 80, offsetWidth: 100 }), 40);
});

test("比一栏还宽时对齐起始边", () => {
  assert.equal(revealScrollLeft({ scrollLeft: 0, clientWidth: 100 }, { offsetLeft: 50, offsetWidth: 200 }), 50);
});
