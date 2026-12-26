import { findingDrafts } from "@/lib/finding-drafts";
import { sessionDrafts } from "@/lib/session-drafts";

import { api, errorText } from "./api.ts";

export const PANEL_PERMISSIONS = [
  "repo:write",
  "review:rerun",
  "review:create",
  "review:complete",
  "review:advance",
  "finding:dispose",
  "finding:dispose-batch",
  "finding:assign",
  "knowledge:write",
  "agent:chat",
  "model:read",
  "model:write",
  "credential:read",
  "credential:write",
] as const;

export type PanelPermission = (typeof PANEL_PERMISSIONS)[number];

const IMPLIED_BY: Partial<Record<PanelPermission, PanelPermission>> = {
  "model:read": "model:write",
  "credential:read": "credential:write",
};

export function permissionImpliedBy(
  permission: PanelPermission,
): PanelPermission | undefined {
  return IMPLIED_BY[permission];
}

export function roleHasPermission(
  permissions: readonly PanelPermission[],
  permission: PanelPermission,
): boolean {
  const impliedBy = permissionImpliedBy(permission);
  return permissions.includes(permission) || (impliedBy !== undefined && permissions.includes(impliedBy));
}

export type PanelSession = {
  username: string;
  displayName: string | null;
  permissions: PanelPermission[];
  isSystemAdmin: boolean;
  mustChangePassword: boolean;
  systemAdmins: string[];
  /** 仓库分配:这个账号能看见的仓库 id。系统管理员不受限,是 null。 */
  repoIds: number[] | null;
  /**
   * Forge 的 web 基址,没有配 Gitea 时是 null。处置 Finding 只发生在 Forge 的
   * pull request 上,面板给出的每一处「还有多少条没处置」都要能凭它点过去。
   */
  giteaUrl: string | null;
};

/** 某一轮审查对应的 pull request 地址。拿不到 Forge 基址时返回 null,调用方不渲染链接。 */
export function pullRequestUrl(
  session: Pick<PanelSession, "giteaUrl">,
  run: { owner: string; repo: string; pullNumber: number },
): string | null {
  if (session.giteaUrl === null) return null;
  return `${session.giteaUrl}/${run.owner}/${run.repo}/pulls/${run.pullNumber}`;
}

let cached: PanelSession | null | undefined;
let pending: Promise<PanelSession | null> | undefined;
let bootstrapNeeded = false;

/** 同一次页面生命周期只探测一次；路由门禁与导航共用这一份身份。 */
export function loadPanelSession(): Promise<PanelSession | null> {
  if (cached !== undefined) return Promise.resolve(cached);
  if (pending !== undefined) return pending;
  pending = api("/session")
    .then(async (response) => {
      if (response.status === 401) {
        const body = (await response.json().catch(() => null)) as { bootstrap?: boolean } | null;
        bootstrapNeeded = body?.bootstrap === true;
        // 接下来登录的可能是另一个人:同一标签页里上一个人的草稿不留给他。
        sessionDrafts.clear();
        findingDrafts.clear();
        return null;
      }
      // 与 `fetchJson` 同形带上状态码:阶段详情页拿它当 `useQuery` 的 queryFn,全局重试判据
      // 按它分 4xx 与其余(issue #444)。
      if (!response.ok) {
        throw Object.assign(new Error(await errorText(response)), { status: response.status });
      }
      bootstrapNeeded = false;
      return (await response.json()) as PanelSession;
    })
    .then((session) => {
      cached = session;
      return session;
    })
    .finally(() => {
      pending = undefined;
    });
  return pending;
}
export function panelNeedsBootstrap(): boolean {
  return bootstrapNeeded;
}

export function clearPanelSession(): void {
  cached = undefined;
  pending = undefined;
  bootstrapNeeded = false;
}

export function hasPermission(session: PanelSession, permission: PanelPermission): boolean {
  return session.isSystemAdmin || session.permissions.includes(permission);
}
