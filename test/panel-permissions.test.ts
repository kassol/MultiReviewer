import assert from "node:assert/strict";
import { test } from "node:test";

import type { PanelPermission } from "../src/panel/permissions.ts";
import { openStore } from "../src/review/store/index.ts";
import { PANEL_ROUTES } from "../src/webhook/server.ts";
import {
  GITEA_REPO,
  hashTestPassword,
  scopedUser,
  seedRepo,
  startPanelHarness,
  startReadyPanelHarness,
  userCookie as userCookieRow,
  type PanelHarness,
} from "./support/panel-harness.ts";

const PASSWORD = "permission-test-password";
const HASH = await hashTestPassword(PASSWORD);

const ROUTE_EXPECTATIONS = [
  ["POST", "/session", "public", "-"],
  ["POST", "/users/bootstrap", "public", "-"],
  ["GET", "/session", "authenticated-only", "-"],
  ["GET", "/users", "system-admin-only", "-"],
  ["POST", "/users", "system-admin-only", "-"],
  ["PUT", "/^\\/users\\/([a-z0-9._-]{1,32})$/", "system-admin-only", "-"],
  ["DELETE", "/^\\/users\\/([a-z0-9._-]{1,32})$/", "system-admin-only", "-"],
  ["POST", "/^\\/users\\/([a-z0-9._-]{1,32})\\/reset-password$/", "system-admin-only", "-"],
  ["PUT", "/session/password", "authenticated-only", "-"],
  ["GET", "/roles", "system-admin-only", "-"],
  ["POST", "/roles", "system-admin-only", "-"],
  ["PUT", "/^\\/roles\\/(\\d+)$/", "system-admin-only", "-"],
  ["DELETE", "/^\\/roles\\/(\\d+)$/", "system-admin-only", "-"],
  ["DELETE", "/session", "authenticated-only", "-"],
  ["GET", "/setup-status", "authenticated-only", "-"],
  ["GET", "/settings", "model:read", "-"],
  ["PUT", "/settings", "model:write", "-"],
  ["GET", "/stats", "authenticated-only", "-"],
  ["GET", "/runs", "authenticated-only", "-"],
  ["GET", "/stages", "authenticated-only", "-"],
  ["GET", "/^\\/stages\\/(.+)$/", "authenticated-only", "-"],
  ["GET", "/^\\/runs\\/(\\d+)$/", "authenticated-only", "run:1"],
  ["GET", "/^\\/runs\\/(\\d+)\\/diff$/", "authenticated-only", "run:1"],
  ["GET", "/^\\/runs\\/(\\d+)\\/trace$/", "authenticated-only", "run:1"],
  ["GET", "/^\\/runs\\/(\\d+)\\/trace\\/stream$/", "authenticated-only", "run:1"],
  ["GET", "/stage-summary", "authenticated-only", "query"],
  ["POST", "/rerun", "review:rerun", "-"],
  ["POST", "/^\\/runs\\/(\\d+)\\/republish$/", "review:rerun", "run:1"],
  ["POST", "/^\\/findings\\/(\\d+)\\/resolve$/", "finding:dispose", "finding:1"],
  ["POST", "/^\\/findings\\/(\\d+)\\/unresolve$/", "finding:dispose", "finding:1"],
  ["PUT", "/^\\/findings\\/(\\d+)\\/assignee$/", "finding:assign", "finding:1"],
  [
    "POST",
    "/^\\/stages\\/(.+)\\/findings\\/dispose-below-threshold$/",
    "finding:dispose-batch",
    "-",
  ],
  [
    "POST",
    "/^\\/stages\\/(.+)\\/root-cause-groups\\/(\\d+)\\/dispose$/",
    "finding:dispose-batch",
    "-",
  ],
  ["POST", "/range-reviews", "review:create", "-"],
  ["GET", "/range-reviews/prefill", "review:create", "query"],
  ["POST", "/^\\/range-reviews\\/(\\d+)\\/advance$/", "review:advance", "range-review:1"],
  ["POST", "/^\\/range-reviews\\/(\\d+)\\/complete$/", "review:complete", "range-review:1"],
  // 每日增量的开关与人工推进同一格(issue #313)。
  ["PUT", "/^\\/range-reviews\\/(\\d+)\\/daily-increment$/", "review:advance", "range-review:1"],
  // 分支列表另给 `repo:write`(issue #350):仓库配置弹窗里的默认分支下拉读它。
  ["GET", "/repo-branches", "anyOf:review:create|knowledge:write|repo:write|agent:chat", "query"],
  ["GET", "/repo-commits", "anyOf:review:create|knowledge:write|agent:chat", "query"],
  ["GET", "/repo-tags", "anyOf:review:create|knowledge:write|agent:chat", "query"],
  ["GET", "/repos/search", "repo:write", "-"],
  ["GET", "/repos", "authenticated-only", "-"],
  ["POST", "/repos", "repo:write", "-"],
  ["DELETE", "/^\\/repos\\/(\\d+)$/", "repo:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/worktree$/", "repo:write", "repo:1"],
  // 模型覆盖与最低报告等级一次写完(issue #302),两个旧端点已经删掉。
  ["PUT", "/^\\/repos\\/(\\d+)\\/settings$/", "repo:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rotate$/", "repo:write", "repo:1"],
  ["GET", "/^\\/repos\\/(\\d+)\\/hooks$/", "authenticated-only", "repo:1"],
  ["GET", "/^\\/repos\\/(\\d+)\\/rules$/", "authenticated-only", "repo:1"],
  // 生效辅助模型的只读投影(issue #303)与知识集读侧同一格:登录加仓库分配即可读。
  ["GET", "/^\\/repos\\/(\\d+)\\/auxiliary-model$/", "authenticated-only", "repo:1"],
  ["GET", "/^\\/repos\\/(\\d+)\\/rule-traces\\/(\\d+)$/", "authenticated-only", "repo:1"],
  ["GET", "/^\\/repos\\/(\\d+)\\/rule-traces\\/(\\d+)\\/stream$/", "authenticated-only", "repo:1"],
  ["DELETE", "/^\\/repos\\/(\\d+)\\/rules\\/(\\d+)$/", "knowledge:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-exploration$/", "knowledge:write", "repo:1"],
  // 知识整理与基点探索同一格(issue #284)。
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-consolidation$/", "knowledge:write", "repo:1"],
  // 修订意图的提交与删除与裁决同一格(ADR 0028,issue #294)。
  ["POST", "/^\\/repos\\/(\\d+)\\/revision-intents$/", "knowledge:write", "repo:1"],
  ["DELETE", "/^\\/repos\\/(\\d+)\\/revision-intents\\/(\\d+)$/", "knowledge:write", "repo:1"],
  // 重试失败的意图与提交、删除同一格(issue #316)。
  ["POST", "/^\\/repos\\/(\\d+)\\/revision-intents\\/(\\d+)\\/retry$/", "knowledge:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-draft\\/confirm$/", "knowledge:write", "repo:1"],
  ["DELETE", "/^\\/repos\\/(\\d+)\\/rule-draft\\/(\\d+)$/", "knowledge:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-proposals\\/(\\d+)\\/accept$/", "knowledge:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-proposals\\/(\\d+)\\/reject$/", "knowledge:write", "repo:1"],
  // 批量裁决与逐条同一格(issue #223):都是「谁定这个仓库的标准」。
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-proposals\\/accept$/", "knowledge:write", "repo:1"],
  ["POST", "/^\\/repos\\/(\\d+)\\/rule-proposals\\/reject$/", "knowledge:write", "repo:1"],
  // 产品(issue #331):读登录即可,按仓库分配收窄或判 404;写全在 repo:write 一格,
  // 归入与移出的那个仓库按分配判(第二个捕获组)。
  ["GET", "/products", "authenticated-only", "-"],
  ["POST", "/products", "repo:write", "-"],
  ["GET", "/^\\/products\\/(\\d+)$/", "authenticated-only", "product:1"],
  ["PUT", "/^\\/products\\/(\\d+)$/", "repo:write", "-"],
  ["DELETE", "/^\\/products\\/(\\d+)$/", "repo:write", "-"],
  ["PUT", "/^\\/products\\/(\\d+)\\/repos\\/(\\d+)$/", "repo:write", "repo:2"],
  ["DELETE", "/^\\/products\\/(\\d+)\\/repos\\/(\\d+)$/", "repo:write", "repo:2"],
  // 产品 tracker 的两条读端点(issue #361):读随产品可见性,不挂权限格。
  ["GET", "/^\\/products\\/(\\d+)\\/specs\\/(\\d+)$/", "authenticated-only", "product:1"],
  ["GET", "/^\\/products\\/(\\d+)\\/specs\\/(\\d+)\\/export$/", "authenticated-only", "product:1"],
  // 人对 tracker 的动作(issue #363):`agent:chat` 加这个产品里的一个仓库分配,与建会话
  // 同一格。正文与标题没有写端点。
  ["PUT", "/^\\/products\\/(\\d+)\\/specs\\/(\\d+)$/", "agent:chat", "product:1"],
  ["PUT", "/^\\/products\\/(\\d+)\\/tickets\\/(\\d+)$/", "agent:chat", "product:1"],
  ["POST", "/^\\/products\\/(\\d+)\\/tickets\\/(\\d+)\\/comments$/", "agent:chat", "product:1"],
  ["POST", "/^\\/products\\/(\\d+)\\/survey$/", "knowledge:write", "product:1"],
  // Agent 会话(issue #332、#333、#334、#336、#337、#356):建与发消息、删、清队列、停止、更新基点、定稿、
  // 传图与传文本附件按 `agent:chat`,读登录即可;会话本身的可见性按创建者在 handler 里判,不是仓库分配
  // 能表达的事,`/agent-sessions/` 下十四个端点因此不声明目标。
  ["GET", "/^\\/products\\/(\\d+)\\/sessions$/", "authenticated-only", "product:1"],
  ["POST", "/^\\/products\\/(\\d+)\\/sessions$/", "agent:chat", "product:1"],
  ["GET", "/^\\/agent-sessions\\/(\\d+)$/", "authenticated-only", "-"],
  ["DELETE", "/^\\/agent-sessions\\/(\\d+)$/", "agent:chat", "-"],
  ["POST", "/^\\/agent-sessions\\/(\\d+)\\/messages$/", "agent:chat", "-"],
  ["DELETE", "/^\\/agent-sessions\\/(\\d+)\\/queue$/", "agent:chat", "-"],
  ["POST", "/^\\/agent-sessions\\/(\\d+)\\/stop$/", "agent:chat", "-"],
  ["POST", "/^\\/agent-sessions\\/(\\d+)\\/baselines\\/([^/]+)\\/([^/]+)\\/update$/", "agent:chat", "-"],
  ["GET", "/^\\/agent-sessions\\/(\\d+)\\/records$/", "authenticated-only", "-"],
  ["GET", "/^\\/agent-sessions\\/(\\d+)\\/stream$/", "authenticated-only", "-"],
  ["POST", "/^\\/agent-sessions\\/(\\d+)\\/images$/", "agent:chat", "-"],
  ["GET", "/^\\/agent-sessions\\/(\\d+)\\/images\\/([0-9a-f-]{36})$/", "authenticated-only", "-"],
  ["POST", "/^\\/agent-sessions\\/(\\d+)\\/files$/", "agent:chat", "-"],
  ["GET", "/^\\/agent-sessions\\/(\\d+)\\/files\\/([0-9a-f-]{36})$/", "authenticated-only", "-"],
  ["GET", "/model-services", "anyOf:model:read|credential:read", "-"],
  [
    "GET",
    "/model-services/providers",
    "anyOf:model:read|model:write|credential:read|credential:write",
    "-",
  ],
  ["POST", "/^\\/model-services\\/builtin\\/preview$/", "credential:write", "-"],
  ["POST", "/^\\/model-services\\/builtin\\/commit$/", "credential:write", "-"],
  ["POST", "/^\\/model-services\\/custom\\/preview$/", "allOf:model:write|credential:write", "-"],
  ["POST", "/^\\/model-services\\/custom\\/commit$/", "allOf:model:write|credential:write", "-"],
  [
    "POST",
    "/^\\/model-services\\/custom\\/([a-z0-9-]{1,64})\\/rename$/",
    "allOf:model:write|credential:write",
    "-",
  ],
  [
    "DELETE",
    "/^\\/model-services\\/custom\\/([a-z0-9-]{1,64})$/",
    "allOf:model:write|credential:write",
    "-",
  ],
  ["POST", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/reverify$/", "credential:write", "-"],
  ["DELETE", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/credential$/", "credential:write", "-"],
  ["POST", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/refresh$/", "model:write", "-"],
  ["PUT", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/model-states$/", "model:write", "-"],
  ["PUT", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/models\\/([^/]+)\\/overrides$/", "model:write", "-"],
  ["POST", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/supplements$/", "model:write", "-"],
  ["DELETE", "/^\\/model-services\\/([A-Za-z0-9_-]+)\\/supplements$/", "model:write", "-"],
] as const;

function routeAccess(access: (typeof PANEL_ROUTES)[number]["access"]): string {
  if (typeof access === "string") return access;
  if ("anyOf" in access) return `anyOf:${access.anyOf.join("|")}`;
  return `allOf:${access.allOf.join("|")}`;
}

/** 第四列:这个端点的目标仓库从哪里认(仓库分配),`-` 是不声明。 */
function routeAssignment(assignment: (typeof PANEL_ROUTES)[number]["assignment"]): string {
  if (assignment === undefined) return "-";
  return assignment.by === "query" ? "query" : `${assignment.by}:${assignment.group}`;
}

function routeKey(route: (typeof PANEL_ROUTES)[number]): string {
  return [
    route.method,
    String(route.pattern),
    routeAccess(route.access),
    routeAssignment(route.assignment),
  ].join(" ");
}

function expectedRouteKey(route: (typeof ROUTE_EXPECTATIONS)[number]): string {
  return `${route[0]} ${route[1]} ${route[2]} ${route[3]}`;
}

async function addPermissionUser(
  h: PanelHarness,
  username: string,
  permissions: readonly PanelPermission[],
): Promise<void> {
  const store = openStore(h.db.url);
  const role = await store.createPanelRole({
    name: `role-${username}`,
    permissions,
    createdAt: "2026-08-20T00:00:00.000Z",
  });
  await store.createPanelUser({
    username,
    displayName: null,
    passwordHash: HASH,
    mustChangePassword: false,
    createdAt: "2026-08-20T00:00:00.000Z",
    isSystemAdmin: false,
    roleId: role.id,
  });
}

async function userCookie(serverUrl: string, username: string): Promise<string> {
  return await userCookieRow(serverUrl, username, PASSWORD);
}

test("角色权限每请求现读:改角色后不用重登立即生效", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  const none = await store.createPanelRole({ name: "无权限", permissions: [], createdAt: new Date().toISOString() });
  const reader = await store.createPanelRole({ name: "模型读", permissions: ["model:read"], createdAt: new Date().toISOString() });
  await store.createPanelUser({
    username: "reader",
    displayName: null,
    passwordHash: HASH,
    mustChangePassword: false,
    createdAt: new Date().toISOString(),
    isSystemAdmin: false,
    roleId: none.id,
  });

  const cookie = await userCookie(h.serverUrl, "reader");
  const request = (): Promise<Response> =>
    fetch(`${h.serverUrl}/api/settings`, { headers: { cookie } });
  assert.equal((await request()).status, 403);
  const update = openStore(h.db.url);
  assert.equal(
    await update.updatePanelUser("reader", { displayName: null, roleId: reader.id, isSystemAdmin: false }),
    "updated",
  );
  assert.equal((await request()).status, 200);
});

test("写权限在会话与端点统一包含对应读权限，review:rerun 保持独立", async () => {
  const h = await startPanelHarness();
  await addPermissionUser(h, "repo-writer", ["repo:write"]);
  await addPermissionUser(h, "effective-model-writer", ["model:write"]);
  await addPermissionUser(h, "effective-credential-writer", ["credential:write"]);
  await addPermissionUser(h, "rerunner", ["review:rerun"]);

  const cases = [
    ["repo-writer", ["repo:write"], "/repos"],
    ["effective-model-writer", ["model:read", "model:write"], "/settings"],
    [
      "effective-credential-writer",
      ["credential:read", "credential:write"],
      "/model-services",
    ],
  ] as const;
  for (const [username, permissions, readPath] of cases) {
    const cookie = await userCookie(h.serverUrl, username);
    const session = await fetch(`${h.serverUrl}/api/session`, {
      headers: { cookie },
    });
    assert.equal(session.status, 200);
    const body = (await session.json()) as { permissions: PanelPermission[] };
    assert.deepEqual(body.permissions, permissions);
    assert.equal(
      (await fetch(`${h.serverUrl}/api${readPath}`, { headers: { cookie } }))
        .status,
      200,
    );
  }

  const rerunCookie = await userCookie(h.serverUrl, "rerunner");
  const rerunSession = await fetch(`${h.serverUrl}/api/session`, {
    headers: { cookie: rerunCookie },
  });
  const rerunBody = (await rerunSession.json()) as { permissions: PanelPermission[] };
  assert.deepEqual(rerunBody.permissions, ["review:rerun"]);
  assert.equal(
    (
      await fetch(`${h.serverUrl}/api/runs`, {
        headers: { cookie: rerunCookie },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${h.serverUrl}/api/rerun`, {
        method: "POST",
        headers: { cookie: rerunCookie, "content-type": "application/json" },
        body: "{}",
      })
    ).status,
    400,
  );
});

test("新增的 knowledge:write 不落到已有角色上,持有它的人也只多这一格", async () => {
  const h = await startPanelHarness();
  // 已有角色只勾了重跑:新增权限格不会自动落到它上面(角色是权限格的子集)。
  await addPermissionUser(h, "rerun-only", ["review:rerun"]);
  const rerunCookie = await userCookie(h.serverUrl, "rerun-only");
  const rerunSession = (await (
    await fetch(`${h.serverUrl}/api/session`, { headers: { cookie: rerunCookie } })
  ).json()) as { permissions: PanelPermission[] };
  assert.deepEqual(rerunSession.permissions, ["review:rerun"]);

  // knowledge:write 不隐含任何读权限:读侧沿用登录加仓库分配(ADR 0019)。
  await addPermissionUser(h, "rule-writer", ["knowledge:write"]);
  const cookie = await userCookie(h.serverUrl, "rule-writer");
  const session = (await (
    await fetch(`${h.serverUrl}/api/session`, { headers: { cookie } })
  ).json()) as { permissions: PanelPermission[] };
  assert.deepEqual(session.permissions, ["knowledge:write"]);
});

test("普通用户不能调用系统管理员端点", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  await store.createPanelUser({
    username: "ordinary",
    displayName: null,
    passwordHash: HASH,
    mustChangePassword: false,
    createdAt: new Date().toISOString(),
    isSystemAdmin: false,
    roleId: null,
  });
  const cookie = await userCookie(h.serverUrl, "ordinary");
  const response = await fetch(`${h.serverUrl}/api/roles`, { headers: { cookie } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "只有系统管理员能做" });
  assert.equal(
    (
      await fetch(`${h.serverUrl}/api/setup-status`, {
        headers: { cookie },
      })
    ).status,
    200,
  );
  assert.equal(
    (await fetch(`${h.serverUrl}/api/setup-status`)).status,
    401,
  );
});

test("无人引用的角色连权限关系一起删除", async () => {
  const h = await startPanelHarness();
  const created = await h.api("POST", "/roles", {
    name: "待删除角色",
    permissions: ["review:rerun"],
  });
  assert.equal(created.status, 201);
  const role = (await created.json()) as { id: number };
  assert.equal((await h.api("DELETE", `/roles/${role.id}`)).status, 204);
  const roles = (await (await h.api("GET", "/roles")).json()) as { roles: { id: number }[] };
  assert.ok(!roles.roles.some((item) => item.id === role.id));
});

test("无角色的普通用户登录即可读仓库、评审记录与处置率", async () => {
  const h = await startPanelHarness();
  const store = openStore(h.db.url);
  await store.createPanelUser({
    username: "plain",
    displayName: null,
    passwordHash: HASH,
    mustChangePassword: false,
    createdAt: "2026-08-26T00:00:00.000Z",
    isSystemAdmin: false,
    roleId: null,
  });
  const cookie = await userCookie(h.serverUrl, "plain");
  for (const path of ["/repos", "/stages", "/runs", "/stats"]) {
    const response = await fetch(`${h.serverUrl}/api${path}`, {
      headers: { cookie },
    });
    assert.equal(response.status, 200, path);
  }
});

test("退役的两个读权限格不再被认得:角色写入回 400", async () => {
  const h = await startPanelHarness();
  for (const retired of ["repo:read", "review:read"]) {
    const created = await h.api("POST", "/roles", { name: `角色-${retired}`, permissions: [retired] });
    assert.equal(created.status, 400, `POST ${retired}`);
    assert.deepEqual(await created.json(), { error: "有认不出的权限格" });
  }
  const role = (await (
    await h.api("POST", "/roles", { name: "评审动作", permissions: ["review:rerun"] })
  ).json()) as { id: number };
  const updated = await h.api("PUT", `/roles/${role.id}`, {
    name: "评审动作",
    permissions: ["review:rerun", "review:read"],
  });
  assert.equal(updated.status, 400);
  assert.deepEqual(await updated.json(), { error: "有认不出的权限格" });
  const roles = (await (await h.api("GET", "/roles")).json()) as {
    roles: { id: number; permissions: string[] }[];
  };
  assert.deepEqual(roles.roles.find((item) => item.id === role.id)?.permissions, ["review:rerun"]);
});

test("手写权限与仓库分配期望表与面板代码路由集合完全相等", () => {
  const actual = PANEL_ROUTES.map(routeKey).sort();
  const expected = ROUTE_EXPECTATIONS.map(expectedRouteKey).sort();
  assert.equal(new Set(actual).size, actual.length, "代码路由表里有重复声明");
  assert.equal(new Set(expected).size, expected.length, "手写期望表里有重复声明");
  assert.deepEqual(actual, expected);
});

test("allOf 路由必须同时持有模型写与凭据写，系统管理员仍无条件放行", async () => {
  const h = await startPanelHarness();
  await addPermissionUser(h, "model-writer", ["model:write"]);
  await addPermissionUser(h, "credential-writer", ["credential:write"]);
  await addPermissionUser(h, "combined-writer", ["model:write", "credential:write"]);
  const modelCookie = await userCookie(h.serverUrl, "model-writer");
  const credentialCookie = await userCookie(h.serverUrl, "credential-writer");
  const combinedCookie = await userCookie(h.serverUrl, "combined-writer");
  const mutations = [
    ["POST", "/model-services/custom/preview"],
    ["POST", "/model-services/custom/commit"],
    ["POST", "/model-services/custom/missing-service/rename"],
    ["DELETE", "/model-services/custom/missing-service"],
  ] as const;
  const invoke = (cookie: string, method: string, path: string): Promise<Response> =>
    fetch(`${h.serverUrl}/api${path}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      body: "{}",
    });

  for (const [method, path] of mutations) {
    assert.equal((await invoke(modelCookie, method, path)).status, 403, `${method} ${path}`);
    assert.equal((await invoke(credentialCookie, method, path)).status, 403, `${method} ${path}`);
    assert.equal(
      (await invoke(combinedCookie, method, path)).status,
      400,
      `${method} ${path} 两格权限应进入业务参数校验`,
    );
    assert.equal((await h.api(method, path, {})).status, 400, `${method} ${path} 管理员应放行`);
  }
});

test("旧模型 API 已从路由表删除，认证后统一返回 404", async () => {
  const h = await startPanelHarness();
  const removed = [
    ["GET", "/catalog"],
    ["GET", "/credentials"],
    ["PUT", "/credentials/openai"],
    ["DELETE", "/credentials/openai"],
    ["GET", "/model-rows"],
    ["POST", "/model-rows"],
    ["DELETE", "/model-rows"],
    ["GET", "/custom-providers"],
    ["POST", "/custom-providers"],
    ["DELETE", "/custom-providers/example"],
  ] as const;
  for (const [method, path] of removed) {
    assert.equal(
      (await h.api(method, path, method === "GET" ? undefined : {})).status,
      404,
      `${method} ${path}`,
    );
  }

  const anonymous = await fetch(`${h.serverUrl}/api/catalog`);
  assert.equal(anonymous.status, 401, "未知 API 仍应先经过会话门禁");
});

test("目录刷新与补录变更只要求模型写权限", async () => {
  const h = await startPanelHarness();
  await addPermissionUser(h, "catalog-model-writer", ["model:write"]);
  await addPermissionUser(h, "catalog-credential-writer", ["credential:write"]);
  const modelCookie = await userCookie(h.serverUrl, "catalog-model-writer");
  const credentialCookie = await userCookie(h.serverUrl, "catalog-credential-writer");
  const mutations = [
    ["POST", "/model-services/missing/refresh"],
    ["POST", "/model-services/missing/supplements"],
    ["DELETE", "/model-services/missing/supplements"],
  ] as const;
  for (const [method, path] of mutations) {
    const invoke = (cookie: string): Promise<Response> =>
      fetch(`${h.serverUrl}/api${path}`, {
        method,
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
    assert.equal((await invoke(credentialCookie)).status, 403, `${method} ${path}`);
    assert.equal(
      (await invoke(modelCookie)).status,
      400,
      `${method} ${path} 模型写权限应进入业务参数校验`,
    );
    assert.equal((await h.api(method, path, {})).status, 400, `${method} ${path} 管理员应放行`);
  }
});

test("人动产品 tracker 要 agent:chat 加这个产品里的仓库分配,缺哪一样都动不了", async () => {
  const at = "2026-09-17T00:00:00.000Z";
  const h = await startReadyPanelHarness({ registerRepo: true });
  const created = await h.api("POST", "/products", { name: "报销系统" });
  assert.equal(created.status, 201);
  const productId = ((await created.json()) as { product: { id: number } }).product.id;
  const store = openStore(h.db.url);
  const specId = (await store.createProductSpec({
    productId,
    title: "报销单可以撤回",
    body: "提交之后改不了。",
    sessionId: null,
    at,
  })).id;
  const ticketId = (await store.createProductTicket({
    specId,
    title: "撤回接口",
    body: "PATCH /expenses/{id}",
    label: "needs-triage",
    sessionId: null,
    at,
  })).id;
  assert.equal(await store.attachProductRepo(productId, GITEA_REPO.id, at), "attached");

  // 两样齐了的那个人;有仓库分配、缺权限格的那个人;有权限格、这个产品里一个仓库都没
  // 分到的那个人。
  const both = await scopedUser(h, "tracker-hand", PASSWORD, at, [GITEA_REPO.id], ["agent:chat"]);
  const noPermission = await scopedUser(h, "tracker-reader", PASSWORD, at, [GITEA_REPO.id]);
  const elsewhere = await seedRepo(h, 505, "acme", "delta");
  const noAssignment = await scopedUser(h, "tracker-outsider", PASSWORD, at, [elsewhere], [
    "agent:chat",
  ]);

  const actions = [
    ["PUT", `/products/${productId}/specs/${specId}`, { state: "closed" }, 200],
    ["PUT", `/products/${productId}/tickets/${ticketId}`, { claimed: true }, 200],
    ["POST", `/products/${productId}/tickets/${ticketId}/comments`, { text: "看过了" }, 201],
  ] as const;
  const call = (cookie: string, method: string, path: string, payload: unknown): Promise<Response> =>
    fetch(`${h.serverUrl}/api${path}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

  for (const [method, path, payload, ok] of actions) {
    const done = await call(both, method, path, payload);
    assert.equal(done.status, ok, `${method} ${path}:${await done.text()}`);

    // 缺权限格:403。
    assert.equal((await call(noPermission, method, path, payload)).status, 403, `${method} ${path}`);

    // 这个产品里一个仓库都没分到:与产品不存在同形回 404,连「有没有这个产品」都问不出来。
    const outside = await call(noAssignment, method, path, payload);
    assert.equal(outside.status, 404, `${method} ${path}`);
    assert.deepEqual(await outside.json(), { error: "没有这个产品" });
  }
});

test("模型写或凭据写权限可读取各自包含的模型服务字段", async () => {
  const h = await startPanelHarness();
  await addPermissionUser(h, "model-service-model-writer", ["model:write"]);
  await addPermissionUser(h, "model-service-credential-writer", ["credential:write"]);
  for (const username of ["model-service-model-writer", "model-service-credential-writer"]) {
    const cookie = await userCookie(h.serverUrl, username);
    const response = await fetch(`${h.serverUrl}/api/model-services`, {
      headers: { cookie },
    });
    assert.equal(response.status, 200, username);
    const body = (await response.json()) as { services: unknown[]; candidates?: unknown[] };
    assert.ok(Array.isArray(body.services));
    assert.equal("candidates" in body, username === "model-service-model-writer");
  }
});
