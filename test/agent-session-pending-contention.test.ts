/**
 * 同一个会话的几条消息在不同连接上同时受理:每条都落进排队消息,一条不少,也不互相等死。
 *
 * 排队消息的序号是 `MAX(seq) + 1`:两笔受理不排队的话会算出同一个号,后提交的那一笔撞上主键,人刚
 * 发的那句话就回了 500。要几条**连接**同时跑才测得出:同一条连接上的调用本来就是排队的。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { openStore } from "../src/review/store/index.ts";
import { makeTestDatabase, testCleanups } from "./support/git-fixture.ts";

const AT = "2026-09-12T00:00:00.000Z";

const cleanups = testCleanups();

test("几个连接同时受理同一会话的消息:每条都留下,重发的不再留一份", async () => {
  const db = await makeTestDatabase();
  cleanups.push(() => db.cleanup());
  const store = openStore(db.url);

  const role = await store.createPanelRole({
    name: "拆需求的人",
    permissions: ["agent:chat"],
    createdAt: AT,
  });
  await store.createPanelUser({
    username: "member",
    displayName: null,
    passwordHash: "unused",
    mustChangePassword: false,
    createdAt: AT,
    isSystemAdmin: false,
    roleId: role.id,
  });
  const product = await store.createProduct({ name: "报销系统", createdAt: AT });
  const session = await store.createAgentSession({
    productId: product.id,
    createdBy: "member",
    purpose: "requirement-breakdown",
    createdAt: AT,
  });

  for (let round = 0; round < 30; round += 1) {
    const texts = ["一", "二", "三", "四"].map((text) => `第 ${round} 轮${text}`);
    // 最后一条重发一遍:同一个客户端消息 id 只留一份。
    const accepted = await Promise.all(
      [...texts, texts.at(-1)!].map((text) =>
        store.acceptAgentSessionMessage(session.id, text, AT, { id: text, mode: "followUp", text }),
      ),
    );
    assert.equal(accepted.filter(({ fresh }) => fresh).length, texts.length);
    const waiting = await store.listAgentSessionPendingMessages(session.id);
    assert.deepEqual(waiting.map(({ text }) => text).sort(), [...texts].sort());
    await store.putAgentSessionPendingMessages(session.id, []);
  }
});
