/**
 * 权限格只管写与动作。读评审记录、仓库与处置率登录即可,能读多少由仓库分配决定
 * (ADR 0018),`repo:read` 与 `review:read` 因此不再是权限格。
 */
export const PANEL_PERMISSIONS = [
  "repo:write",
  "review:rerun",
  "review:create",
  "review:complete",
  "review:advance",
  "finding:dispose",
  "finding:dispose-batch",
  // 把一条 Finding 指派给另一位提交者(CONTEXT.md 指派)。独立一格:谁来分活与谁能处置
  // 是两件事,处置权不因指派而变。
  "finding:assign",
  "knowledge:write",
  // 开 Agent 会话与在里面发消息(CONTEXT.md Agent 会话,issue #332)。独立一格,不在
  // `IMPLIED_PANEL_PERMISSIONS` 里出现任何一侧:谁能花模型费由勾这一格明确决定,读会话
  // 不要它(读按创建者判)。
  "agent:chat",
  "model:read",
  "model:write",
  "credential:read",
  "credential:write",
] as const;

export type PanelPermission = (typeof PANEL_PERMISSIONS)[number];

const PANEL_PERMISSION_SET: ReadonlySet<string> = new Set(PANEL_PERMISSIONS);

export function isPanelPermission(value: string): value is PanelPermission {
  return PANEL_PERMISSION_SET.has(value);
}

const IMPLIED_PANEL_PERMISSIONS: Partial<Record<PanelPermission, PanelPermission>> = {
  "model:read": "model:write",
  "credential:read": "credential:write",
};

/** 把角色存储的权限格展开为请求鉴权与会话对外统一使用的有效权限。 */
export function effectivePanelPermissions(
  permissions: readonly PanelPermission[],
): PanelPermission[] {
  const granted = new Set(permissions);
  return PANEL_PERMISSIONS.filter((permission) => {
    const impliedBy = IMPLIED_PANEL_PERMISSIONS[permission];
    return granted.has(permission) || (impliedBy !== undefined && granted.has(impliedBy));
  });
}
