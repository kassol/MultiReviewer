import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createDraftStore,
  draftAfterAccepted,
  draftAfterFailed,
  draftKey,
} from "./session-drafts.ts";

/** 内存里的 `sessionStorage`。换一个 store 接同一份即「刷新」。 */
function memoryStorage(entries: Record<string, string> = {}) {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

test("草稿按会话分开存,刷新后还在", () => {
  const storage = memoryStorage();
  createDraftStore(() => storage).write(1, "写给一号");
  const reloaded = createDraftStore(() => storage);
  assert.equal(reloaded.read(1), "写给一号");
  assert.equal(reloaded.read(2), "");
});

test("清空输入即删键", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.write(1, "字");
  store.write(1, "");
  assert.equal(storage.map.size, 0);
});

test("空闲时发送:受理即删,等待时新打的字留着", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.write(1, "第一句");
  store.take(1, "第一句");
  assert.equal(store.read(1), "");
  store.write(1, "第二句");
  store.accepted(1, "第一句");
  assert.equal(store.read(1), "第二句");
  assert.equal(storage.getItem(draftKey(1)), "第二句");
});

test("新打的字恰好以发出去的那段开头,受理时也不误删", () => {
  const store = createDraftStore(() => memoryStorage());
  store.take(1, "继续");
  store.write(1, "继续看");
  store.accepted(1, "继续");
  assert.equal(store.read(1), "继续看");
});

test("发送失败把那段放回来,后打的字接在下一行", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.take(1, "第一句");
  store.failed(1);
  assert.equal(store.read(1), "第一句");
  store.take(1, "第一句");
  store.write(1, "第二句");
  store.failed(1);
  assert.equal(store.read(1), "第一句\n第二句");
  assert.equal(storage.getItem(draftKey(1)), "第一句\n第二句");
});

test("还没受理就刷新:发出去的那段仍在", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.take(1, "第一句");
  assert.equal(createDraftStore(() => storage).read(1), "第一句");
  store.accepted(1, "第一句");
  assert.equal(storage.map.size, 0);
});

test("执行中发送:受理前留在输入框,受理后只去掉发出去的那一段", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.write(1, "排队这句 ");
  store.accepted(1, "排队这句");
  assert.equal(storage.map.size, 0);
  store.write(1, "排队这句\n还有一句");
  store.accepted(1, "排队这句");
  assert.equal(store.read(1), "还有一句");
});

test("受理后开头对不上就整段留着", () => {
  assert.equal(draftAfterAccepted("改过的开头", "原来的开头"), "改过的开头");
  assert.equal(draftAfterAccepted("", "原来的开头"), "");
  assert.equal(draftAfterFailed("", "发出去的"), "发出去的");
});

test("登出清掉全部草稿,别的键不动;在途的那条失败也不再冒出来", () => {
  const storage = memoryStorage({ [draftKey(9)]: "刷新前存的", other: "x" });
  const store = createDraftStore(() => storage);
  store.write(1, "字");
  store.take(2, "在途");
  store.clear();
  store.failed(2);
  assert.deepEqual([...storage.map], [["other", "x"]]);
  assert.deepEqual([1, 2, 9].map(store.read), ["", "", ""]);
});

test("会话没了:草稿与在途的那条都不残留", () => {
  const storage = memoryStorage();
  const store = createDraftStore(() => storage);
  store.take(1, "在途");
  store.drop(1);
  store.failed(1);
  assert.equal(store.read(1), "");
  assert.equal(storage.map.size, 0);
});

test("存储取不到时退回内存", () => {
  const store = createDraftStore(() => {
    throw new Error("SecurityError");
  });
  store.write(1, "字");
  assert.equal(store.read(1), "字");
  store.clear();
  assert.equal(store.read(1), "");
});

test("超额时退回内存,也不留一段过时的", () => {
  const storage = memoryStorage({ [draftKey(1)]: "旧" });
  const store = createDraftStore(() => ({
    ...storage,
    length: storage.length,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  }));
  store.write(1, "旧的后面");
  assert.equal(store.read(1), "旧的后面");
  assert.equal(storage.map.size, 0);
});

test("写入通知订阅者,退订后不再通知", () => {
  const store = createDraftStore(() => memoryStorage());
  let calls = 0;
  const off = store.subscribe(() => (calls += 1));
  store.write(1, "字");
  off();
  store.write(1, "字字");
  assert.equal(calls, 1);
});
