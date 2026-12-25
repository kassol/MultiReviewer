import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cross2Icon, CrossCircledIcon, DotsHorizontalIcon, PlusIcon } from "@radix-ui/react-icons";
import { Badge, Callout, Checkbox, Dialog, DropdownMenu, Flex, IconButton, Select, Skeleton, Switch, Table, Tabs, Text, TextField, Tooltip } from "@radix-ui/themes";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";

import { CardShell } from "@/components/card-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState } from "@/components/empty-state";
import { FeedbackCallout, type Feedback } from "@/components/feedback-callout";
import { PageBody } from "@/components/page-body";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/theme-button";
import { useDialogReturnFocus } from "@/components/use-dialog-return-focus";
import { localMinute } from "@/lib/time";
import { fetchJson, send } from "./api.ts";
import { TAB_TRIGGER } from "@/components/tab-trigger";
import {
  PANEL_PERMISSIONS,
  permissionImpliedBy,
  roleHasPermission,
  type PanelPermission,
} from "./session.ts";

type Role = {
  id: number;
  name: string;
  permissions: PanelPermission[];
  createdAt: string;
};

type User = {
  username: string;
  displayName: string | null;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  isSystemAdmin: boolean;
  roleId: number | null;
  /** 仓库分配。系统管理员不受限,这一列对他没有意义。 */
  repoIds: number[];
};

/** 仓库多选要的那几格,来自 `GET /api/repos`。 */
type AssignableRepo = {
  repoId: number;
  owner: string;
  repo: string;
};

type NewUser = {
  username: string;
  displayName: string;
  password: string;
  roleId: number | null;
  repoIds: number[];
};

type PermissionInfo = {
  id: PanelPermission;
  resource: "仓库" | "评审" | "会话" | "模型" | "凭据";
  action: string;
  hint: string;
};

const PERMISSION_INFO: readonly PermissionInfo[] = [
  { id: "repo:write", resource: "仓库", action: "管理", hint: "搜索、注册和移除仓库，修改模型组合和轮转 Key。" },
  { id: "review:rerun", resource: "评审", action: "重新运行", hint: "重新运行一次评审，会产生模型调用费用并在 PR 上发布评论。" },
  { id: "review:create", resource: "评审", action: "发起", hint: "发起范围审查，并立即启动首轮 Review Run。" },
  { id: "review:advance", resource: "评审", action: "增量评审", hint: "为范围审查选择新的比较项并推进，启动新一轮 Review Run。" },
  { id: "review:complete", resource: "评审", action: "审查完成", hint: "将范围审查标记为审查完成，关闭容器 pull request 并删除两条临时分支，比较项从此不再推进。" },
  { id: "finding:dispose", resource: "评审", action: "处置", hint: "在面板处置 Finding 并填写可选处置备注；Forge 评论的 Disposition 将同步更新。" },
  { id: "finding:dispose-batch", resource: "评审", action: "批量处置", hint: "在阶段详情一次处置低于该仓库最低报告等级的全部未处置项；逐条处置权限不包含它。" },
  { id: "finding:assign", resource: "评审", action: "指派", hint: "把一条 Finding 指派给代码仓库的另一位提交者，或取消指派；不改变谁能处置。" },
  { id: "knowledge:write", resource: "评审", action: "知识治理", hint: "新增、修改和废止这个仓库的评审规则，每次变更推进一个知识集版本。" },
  { id: "agent:chat", resource: "会话", action: "对话", hint: "在产品下建 Agent 会话并在会话里发消息，会产生模型调用费用；读会话不需要这一格，会话只有创建者看得到。" },
  { id: "model:read", resource: "模型", action: "查看", hint: "查看审查策略和模型服务。" },
  { id: "model:write", resource: "模型", action: "管理", hint: "修改模型组合、手动添加模型和管理自定义模型服务。" },
  { id: "credential:read", resource: "凭据", action: "查看", hint: "查看已配置凭据和 Key 末 4 位。" },
  { id: "credential:write", resource: "凭据", action: "管理", hint: "新增、更新和删除模型凭据。" },
];

const RESOURCES = ["仓库", "评审", "会话", "模型", "凭据"] as const;

function toggleRepoId(repoIds: readonly number[], repoId: number): number[] {
  return repoIds.includes(repoId)
    ? repoIds.filter((item) => item !== repoId)
    : [...repoIds, repoId];
}

/** 勾选里去掉刚从注册表移除的仓库:它在列表上已经没有那一行,人没法自己取消。 */
function registeredRepoIds(repoIds: readonly number[], repos: readonly AssignableRepo[]): number[] {
  return repoIds.filter((repoId) => repos.some((repo) => repo.repoId === repoId));
}

export function AccessControlPage() {
  const queryClient = useQueryClient();
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [createKind, setCreateKind] = useState<"user" | "role" | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "reset" | "delete-user" | "delete-role"; id: string; label: string } | null>(null);
  const [resetPassword, setResetPassword] = useState("");
  const [assign, setAssign] = useState<{ user: User; repoIds: number[] } | null>(null);
  /** 权限编辑当前停在哪个角色 tab。null 或已删角色时落回第一个角色。 */
  const [roleTab, setRoleTab] = useState<string | null>(null);
  /**
   * 确认弹窗关闭带退场动画,`confirm` 一清空,还在淡出的那一帧就会渲染出「删除用户 undefined？」
   * ——弹窗的文案全挂在它上面(issue #382)。记住最后一个非空值,退场期间照它渲染;能不能点、
   * 点了做什么仍读 `confirm`,关掉的弹窗不该还动得了东西。
   */
  const lastConfirm = useRef(confirm);
  if (confirm !== null) lastConfirm.current = confirm;
  const shownConfirm = confirm ?? lastConfirm.current;
  const assignFocus = useDialogReturnFocus(() => document.getElementById("create-user-trigger"));
  const confirmFallbackId = useRef<"create-user-trigger" | "create-role-trigger">("create-user-trigger");
  const confirmFocus = useDialogReturnFocus(() =>
    document.getElementById(confirmFallbackId.current)
      ?? document.getElementById("create-user-trigger")
      ?? document.getElementById("create-role-trigger"),
  );

  const captureUserMenu = (event: { currentTarget: HTMLElement }): void => {
    confirmFallbackId.current = "create-user-trigger";
    confirmFocus.captureTrigger(event);
  };

  const usersQuery = useQuery({
    queryKey: ["users"],
    queryFn: async () => (await fetchJson<{ users: User[] }>("/users")).users,
  });
  const rolesQuery = useQuery({
    queryKey: ["roles"],
    queryFn: async () => (await fetchJson<{ roles: Role[] }>("/roles")).roles,
  });
  const reposQuery = useQuery({
    queryKey: ["repos"],
    queryFn: () => fetchJson<AssignableRepo[]>("/repos"),
  });

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ["users"] });
    void queryClient.invalidateQueries({ queryKey: ["roles"] });
  };

  const createUser = useMutation({
    mutationFn: async (input: NewUser) =>
      send<{ username: string }>("/users", "POST", input),
    onSuccess: ({ username }) => {
      setCreateKind(null);
      setFeedback({ text: `已创建用户 ${username}；首次登录必须修改密码。`, error: false });
      refresh();
    },
    // 弹窗开着时错误写在弹窗里(遮罩会挡住页顶);请求还没回来人就关了弹窗,才报到页顶。
    onError: (error: Error & { status?: number }) => {
      // 404 即所选角色或仓库刚被别人删掉:两份列表都重取,已不在的那一项随之从选择里消失。
      if (error.status === 404) {
        void queryClient.invalidateQueries({ queryKey: ["roles"] });
        void queryClient.invalidateQueries({ queryKey: ["repos"] });
      }
      if (createKind !== "user") setFeedback({ text: error.message, error: true });
    },
  });

  const createRole = useMutation({
    mutationFn: async (name: string) =>
      send<Role>("/roles", "POST", { name, permissions: [] }),
    onSuccess: (role) => {
      setCreateKind(null);
      // 直接切到新角色的 tab:创建的下一步就是给它开权限,不让人再找一遍。
      setRoleTab(String(role.id));
      setFeedback({ text: `已创建角色 ${role.name}，在下方为它开启权限。`, error: false });
      refresh();
    },
    onError: (error: Error) => {
      if (createKind !== "role") setFeedback({ text: error.message, error: true });
    },
  });

  const openCreateDialog = (kind: "user" | "role"): void => {
    createUser.reset();
    createRole.reset();
    setFeedback(null);
    setCreateKind(kind);
  };

  const closeCreateDialog = (): void => {
    setCreateKind(null);
    setFeedback(null);
  };

  /** 打开确认弹窗。上一次失败的错误随重开清掉。 */
  const openConfirm = (target: NonNullable<typeof confirm>): void => {
    destructive.reset();
    setFeedback(null);
    setConfirm(target);
  };

  const updateUser = useMutation({
    mutationFn: async (input: { user: User; roleId: number | null }) => {
      await send(`/users/${encodeURIComponent(input.user.username)}`, "PUT", {
        displayName: input.user.displayName,
        roleId: input.roleId,
        isSystemAdmin: false,
      });
    },
    onSuccess: () => {
      setFeedback({ text: "角色已更新，立即生效。", error: false });
      refresh();
    },
    onError: (error: Error) => {
      setFeedback({ text: error.message, error: true });
      refresh();
    },
  });

  const assignRepos = useMutation({
    mutationFn: async (input: { user: User; repoIds: number[] }) => {
      await send(`/users/${encodeURIComponent(input.user.username)}`, "PUT", {
        displayName: input.user.displayName,
        roleId: input.user.roleId,
        isSystemAdmin: false,
        repoIds: input.repoIds,
      });
    },
    onSuccess: (_value, { user }) => {
      setAssign(null);
      setFeedback({ text: `已更新 ${user.username} 的仓库分配。`, error: false });
      refresh();
    },
    onError: (error: Error & { status?: number }) => {
      if (error.status === 404) {
        void queryClient.invalidateQueries({ queryKey: ["repos"] });
        refresh();
      }
      if (assign === null) setFeedback({ text: error.message, error: true });
    },
  });

  const updateRole = useMutation({
    mutationFn: async (input: { role: Role; permission: PanelPermission }) => {
      const permissions = input.role.permissions.includes(input.permission)
        ? input.role.permissions.filter((item) => item !== input.permission)
        : [...input.role.permissions, input.permission];
      return send<Role>(`/roles/${input.role.id}`, "PUT", { name: input.role.name, permissions });
    },
    // 开关翻转本身就是成功反馈,这里不再往页顶推一条提示;失败才需要说话。
    onSuccess: refresh,
    onError: (error: Error) => setFeedback({ text: error.message, error: true }),
  });

  const destructive = useMutation({
    mutationFn: async (input: { target: NonNullable<typeof confirm>; password?: string }) => {
      const { target } = input;
      const path = target.kind === "reset"
        ? `/users/${encodeURIComponent(target.id)}/reset-password`
        : target.kind === "delete-user"
          ? `/users/${encodeURIComponent(target.id)}`
          : `/roles/${target.id}`;
      await send(
        path,
        target.kind === "reset" ? "POST" : "DELETE",
        target.kind === "reset" ? { password: input.password } : undefined,
      );
    },
    onSuccess: (_value, { target }) => {
      setConfirm(null);
      setResetPassword("");
      setFeedback({
        text: target.kind === "reset" ? `${target.label} 的密码已重置，现有会话已作废。` : `${target.label} 已删除。`,
        error: false,
      });
      if (target.kind === "reset") {
        refresh();
      } else {
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: ["users"] }),
          queryClient.invalidateQueries({ queryKey: ["roles"] }),
        ]).then(() => confirmFocus.restoreFocus());
      }
    },
    onError: (error: Error) => {
      if (confirm === null) setFeedback({ text: error.message, error: true });
    },
  });

  const users = usersQuery.data ?? [];
  const roles = rolesQuery.data ?? [];
  const repos = reposQuery.data ?? [];
  const adminCount = users.filter((user) => user.isSystemAdmin).length;
  const unclaimed = useMemo(() => {
    return new Set(
      PANEL_PERMISSIONS.filter(
        (permission) => !roles.some((role) => roleHasPermission(role.permissions, permission)),
      ),
    );
  }, [roles]);
  const pending = usersQuery.isPending || rolesQuery.isPending;
  const loadError = usersQuery.error ?? rolesQuery.error ?? reposQuery.error;
  // 选中的角色 tab。没点过或角色已删时落回第一个,角色为空即整段换空态。
  const selectedRole = roles.find((role) => String(role.id) === roleTab) ?? roles[0];

  return (
    <>
      <PageBody className="gap-4 pb-5 sm:pb-5">
        <PageHeader
          title="访问控制"
        />
        <FeedbackCallout feedback={feedback} />
        {loadError === null ? null : (
          <Callout.Root role="alert" color="red" size="1">
            <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
            <Callout.Text>{(loadError as Error).message}</Callout.Text>
          </Callout.Root>
        )}
        {pending ? (
          <div className="flex flex-col gap-5" role="status" aria-label="正在加载访问控制" aria-busy="true">
            <Skeleton aria-hidden className="h-56" />
            <Skeleton aria-hidden className="h-80" />
          </div>
        ) : (
          <>
            <CardShell className="overflow-hidden" aria-labelledby="users-heading">
              <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-[11px] sm:px-5">
                <h2 id="users-heading" className="flex items-baseline gap-2 text-2xl font-bold tracking-[-0.015em]">
                  用户 <span className="font-mono text-xs font-normal text-text-muted">{users.length}</span>
                </h2>
                <CreateDialog
                  kind="user"
                  open={createKind === "user"}
                  busy={createUser.isPending}
                  error={createUser.error}
                  roles={roles}
                  repos={repos}
                  trigger={<Button id="create-user-trigger" variant="solid" size={{ initial: "4", sm: "2" }}><PlusIcon />新建用户</Button>}
                  onOpen={() => openCreateDialog("user")}
                  onClose={closeCreateDialog}
                  onUser={(input) => { setFeedback(null); createUser.mutate(input); }}
                  onRole={(name) => { setFeedback(null); createRole.mutate(name); }}
                />
              </div>
              {/* 横向滚动发生在 Radix ScrollArea 的视口上:首列的 sticky 是相对它定位的,
                  外面再套一层 overflow 容器,滚的就是外层,首列永远钉不住(issue #382)。
                  视口里那层包装默认 `width: fit-content`,横向放不下时会把每列压到
                  min-content(中文一字一行),改成 max-content 让列按内容排、放不下就滚。 */}
              <Table.Root size="2" className="border-t border-line [&_.rt-ScrollAreaViewport>*]:w-max">
                <caption className="sr-only">用户、角色和账号状态</caption>
                <Table.Header className="bg-sunken text-sm font-bold text-text-muted">
                  <Table.Row>
                    {/* 粘性首列的底必须不透明:其余列从它下面滚过去。sunken 是 5% 的半透明灰,
                        只给它内容会透出来;白底打底、灰层叠在上面,颜色与表头其余格一致。 */}
                    <Table.ColumnHeaderCell className="sticky left-0 z-20 bg-surface bg-[image:linear-gradient(var(--v8-surface-sunken),var(--v8-surface-sunken))]">用户名</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell>显示名</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell>角色</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell>已分配仓库</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell>创建</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell>最后登录</Table.ColumnHeaderCell>
                    <Table.ColumnHeaderCell><span className="sr-only">操作</span></Table.ColumnHeaderCell>
                  </Table.Row>
                </Table.Header>
                <Table.Body>
                  {users.map((user) => (
                    // align="center":每格内容高度不一(头像行、下拉、纯文本),顶对齐会让
                    // 整行看着错位——这正是走查里点名的问题。
                    <Table.Row key={user.username} align="center" className="group hover:bg-sunken">
                      <Table.RowHeaderCell className="sticky left-0 z-10 bg-surface font-semibold group-hover:bg-[image:linear-gradient(var(--v8-surface-sunken),var(--v8-surface-sunken))]">
                        <div className="flex items-center gap-2 whitespace-nowrap">
                          <span
                            aria-hidden
                            className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                              user.isSystemAdmin ? "bg-[image:var(--v8-avatar-gradient)] text-white" : "bg-fill text-text-secondary"
                            }`}
                          >
                            {user.username.slice(0, 1).toUpperCase()}
                          </span>
                          <Tooltip content={user.username}>
                            <span
                              tabIndex={0}
                              className="max-w-56 truncate rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                            >
                              {user.username}
                            </span>
                          </Tooltip>
                          {user.isSystemAdmin ? <Badge color="gray" variant="soft">系统管理员</Badge> : null}
                          {user.mustChangePassword ? <StatusBadge tone="warning">待改密</StatusBadge> : null}
                        </div>
                      </Table.RowHeaderCell>
                      <Table.Cell className="max-w-48 text-text-muted">
                        {/* 空串与 null 同义:创建时显示名可留空,留空存的就是空串。 */}
                        {user.displayName === null || user.displayName === "" ? "—" : (
                          <Tooltip content={user.displayName}>
                            <span
                              tabIndex={0}
                              className="block max-w-48 truncate rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                            >
                              {user.displayName}
                            </span>
                          </Tooltip>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        {user.isSystemAdmin ? (
                          <span className="text-text-muted">全部权限</span>
                        ) : (
                          <Select.Root
                            size={{ initial: "3", sm: "2" }}
                            value={user.roleId === null ? "unassigned" : String(user.roleId)}
                            disabled={updateUser.isPending}
                            onValueChange={(value) => updateUser.mutate({
                              user,
                              roleId: value === "unassigned" ? null : Number(value),
                            })}
                          >
                            {/* ghost 形态:表格里一格一个描边框太重,行内属性编辑只要
                                文字加箭头;未分配用琥珀字色保留警示。 */}
                            <Select.Trigger
                              variant="ghost"
                              aria-label={`${user.username} 的角色`}
                              color={user.roleId === null ? "amber" : "gray"}
                              className="max-w-44"
                            />
                            <Select.Content position="popper" color="gray">
                              <Select.Item value="unassigned">未分配角色</Select.Item>
                              {roles.map((role) => (
                                <Select.Item key={role.id} value={String(role.id)}>{role.name}</Select.Item>
                              ))}
                            </Select.Content>
                          </Select.Root>
                        )}
                      </Table.Cell>
                      <Table.Cell>
                        {user.isSystemAdmin ? (
                          <span className="text-text-muted">全部仓库</span>
                        ) : (
                          <Button
                            variant="ghost"
                            color="gray"
                            size={{ initial: "4", sm: "1" }}
                            aria-label={`分配 ${user.username} 的仓库`}
                            onClick={(event) => { setFeedback(null); assignRepos.reset(); assignFocus.captureTrigger(event); setAssign({ user, repoIds: user.repoIds }); }}
                          >
                            <span className="font-mono">{user.repoIds.length}</span> 个
                          </Button>
                        )}
                      </Table.Cell>
                      <Table.Cell className="font-mono text-xs whitespace-nowrap text-text-muted">{localMinute(user.createdAt)}</Table.Cell>
                      <Table.Cell className="text-xs whitespace-nowrap text-text-muted">{user.lastLoginAt === null ? "从未" : <span className="font-mono">{localMinute(user.lastLoginAt)}</span>}</Table.Cell>
                      <Table.Cell>
                        {/* 行操作收进「…」菜单,与首页仓库行同一语法:两颗带字按钮逐行
                            重复只会把表格拖宽。菜单项一选中菜单就关,焦点来源因此记在
                            这颗「…」上,确认弹窗关闭后还回来。记在指针按下与按键上:
                            菜单就是由它们打开的,键盘打开时不会有 click。 */}
                        <div className="flex justify-end">
                          <DropdownMenu.Root>
                            <DropdownMenu.Trigger>
                              <IconButton
                                variant="ghost"
                                color="gray"
                                size={{ initial: "3", sm: "1" }}
                                aria-label={`${user.username} 的操作`}
                                onPointerDown={captureUserMenu}
                                onKeyDown={captureUserMenu}
                              >
                                <DotsHorizontalIcon aria-hidden />
                              </IconButton>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Content align="end" size="2">
                              <DropdownMenu.Item onSelect={() => openConfirm({ kind: "reset", id: user.username, label: user.username })}>重置密码</DropdownMenu.Item>
                              <DropdownMenu.Item color="red" onSelect={() => openConfirm({ kind: "delete-user", id: user.username, label: user.username })}>删除用户</DropdownMenu.Item>
                            </DropdownMenu.Content>
                          </DropdownMenu.Root>
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  ))}
                </Table.Body>
              </Table.Root>
            </CardShell>

            <CardShell className="overflow-hidden" aria-labelledby="permissions-heading">
              <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-[11px] sm:px-5">
                <h2 id="permissions-heading" className="text-2xl font-bold tracking-[-0.015em]">角色权限</h2>
                <CreateDialog
                  kind="role"
                  open={createKind === "role"}
                  busy={createRole.isPending}
                  error={createRole.error}
                  trigger={<Button id="create-role-trigger" variant="soft" color="gray" size={{ initial: "4", sm: "2" }}><PlusIcon />新建角色</Button>}
                  onOpen={() => openCreateDialog("role")}
                  onClose={closeCreateDialog}
                  onUser={(input) => { setFeedback(null); createUser.mutate(input); }}
                  onRole={(name) => { setFeedback(null); createRole.mutate(name); }}
                />
              </div>
              {roles.length === 0 || selectedRole === undefined ? (
                <div className="border-t border-line px-4 pb-4 sm:px-5">
                  <EmptyState
                    title="尚无自定义角色"
                    description="新建角色后在这里逐项开启权限;系统管理员始终拥有全部权限。"
                  />
                </div>
              ) : (
                /* 一次编辑一个角色:横排一列一个角色的矩阵在角色多时挤成窄柱,勾选格离
                   权限名越来越远。顶部选角色,下面整块都是这个角色的权限清单。 */
                <Tabs.Root
                  value={String(selectedRole.id)}
                  onValueChange={setRoleTab}
                  className="flex min-w-0 flex-col border-t border-line"
                >
                  <Tabs.List
                    size="2"
                    className="overflow-x-auto px-2 shadow-[inset_0_-1px_0_0_var(--v8-border-chrome)] sm:px-3"
                    aria-label="选择要编辑的角色"
                  >
                    {roles.map((role) => (
                      <Tabs.Trigger key={role.id} value={String(role.id)} className={TAB_TRIGGER}>
                        {role.name}
                        <Badge
                          color={selectedRole.id === role.id ? "blue" : "gray"}
                          variant="soft"
                          radius="full"
                          size="1"
                          className="ml-1.5 tabular-nums"
                        >
                          {users.filter((user) => user.roleId === role.id).length}
                        </Badge>
                      </Tabs.Trigger>
                    ))}
                  </Tabs.List>
                  <div className="flex flex-col gap-3 px-4 py-3.5 sm:px-5">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <Text size="1" color="gray">
                        系统管理员（<span className="font-mono">{adminCount}</span> 位）始终拥有全部权限，不在角色内。
                      </Text>
                      <Button
                        variant="ghost"
                        color="red"
                        size={{ initial: "3", sm: "1" }}
                        onClick={(event) => { confirmFallbackId.current = "create-role-trigger"; confirmFocus.captureTrigger(event); openConfirm({ kind: "delete-role", id: String(selectedRole.id), label: selectedRole.name }); }}
                      >
                        删除角色
                      </Button>
                    </div>
                    <ul className="overflow-hidden rounded-lg border border-card-line">
                      {RESOURCES.flatMap((resource) => [
                        <li key={`${resource}-heading`} className="border-t border-line bg-sunken px-4 py-1.5 text-xs font-medium text-text-muted first:border-t-0">
                          {resource}
                        </li>,
                        ...PERMISSION_INFO.filter((permission) => permission.resource === resource).map((permission) => {
                          const impliedBy = permissionImpliedBy(permission.id);
                          const implied = impliedBy !== undefined && selectedRole.permissions.includes(impliedBy);
                          const locked = updateRole.isPending || implied;
                          return (
                            <li key={permission.id} className="border-t border-line">
                              {/* 整行是一层 <label>:35px 的拨杆在手机上太窄,权限名和说明本来就是
                                  这个开关的标签,点它们跟着切换。浏览器把 label 的点击转投给它标注的
                                  控件(Switch 渲染成 <button>,属于可标注元素),开关自身的键盘与焦点
                                  行为不变。 */}
                              <label className={`flex items-center justify-between gap-3 px-4 py-2.5 ${locked ? "" : "cursor-pointer"}`}>
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                    <span className="text-sm font-medium">{permission.action}</span>
                                    {implied ? (
                                      <Badge color="gray" variant="soft" size="1">随「管理」生效</Badge>
                                    ) : null}
                                    {/* 跨角色的盲区提示只在真盲的那一行亮:除系统管理员外,
                                        这项能力当前无人可用。 */}
                                    {unclaimed.has(permission.id) ? (
                                      <Badge color="amber" variant="soft" size="1">未授予任何角色</Badge>
                                    ) : null}
                                  </div>
                                  <p className="text-xs text-text-muted">{permission.hint}</p>
                                </div>
                                <Switch
                                  size="2"
                                  className="shrink-0"
                                  aria-label={`${selectedRole.name}的${permission.resource}${permission.action}权限${implied ? "，已随管理权限授予" : ""}`}
                                  checked={roleHasPermission(selectedRole.permissions, permission.id)}
                                  disabled={locked}
                                  onCheckedChange={() => updateRole.mutate({ role: selectedRole, permission: permission.id })}
                                />
                              </label>
                            </li>
                          );
                        }),
                      ])}
                    </ul>
                  </div>
                </Tabs.Root>
              )}
            </CardShell>
          </>
        )}
      </PageBody>
      <Dialog.Root open={assign !== null} onOpenChange={(open) => { if (!open) setAssign(null); }}>
        <Dialog.Content onCloseAutoFocus={assignFocus.onCloseAutoFocus} maxWidth="440px" maxHeight="calc(100dvh - 2rem)" size={{ initial: "2", sm: "3" }}>
          <Dialog.Title size="4" mb="2">分配仓库</Dialog.Title>
          <Dialog.Description size="2" color="gray">
            勾选 {assign?.user.username} 能看到的仓库。系统管理员不受分配限制。
          </Dialog.Description>
          <div className="mt-4">
            <RepoChecklist
              repos={repos}
              selected={assign?.repoIds ?? []}
              disabled={assignRepos.isPending}
              onToggle={(repoId) => setAssign((current) => current === null
                ? current
                : { ...current, repoIds: toggleRepoId(current.repoIds, repoId) })}
            />
          </div>
          {assignRepos.error === null ? null : (
            <div className="mt-4">
              <FeedbackCallout feedback={{ text: assignRepos.error.message, error: true }} />
            </div>
          )}
          <Flex gap="3" mt="4" justify="end" direction={{ initial: "column-reverse", sm: "row" }}>
            <Dialog.Close><Button type="button" variant="outline" color="gray" size={{ initial: "4", sm: "2" }}>取消</Button></Dialog.Close>
            <Button
              variant="solid"
              size={{ initial: "4", sm: "2" }}
              disabled={assignRepos.isPending}
              onClick={() => {
                if (assign === null) return;
                // 仓库列表没读到时照原样提交,不能拿空列表把已有分配滤光。
                assignRepos.mutate(reposQuery.data === undefined
                  ? assign
                  : { ...assign, repoIds: registeredRepoIds(assign.repoIds, reposQuery.data) });
              }}
            >
              {assignRepos.isPending ? "保存中…" : "保存"}
            </Button>
          </Flex>
        </Dialog.Content>
      </Dialog.Root>
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => { if (!open) { setConfirm(null); setResetPassword(""); } }}
        onCloseAutoFocus={confirmFocus.onCloseAutoFocus}
        maxWidth="440px"
        maxHeight="calc(100dvh - 2rem)"
        title={
          shownConfirm?.kind === "reset"
            ? "重置密码"
            : shownConfirm?.kind === "delete-role"
              ? `删除角色 ${shownConfirm.label}？`
              : `删除用户 ${shownConfirm?.label}？`
        }
        titleSize="4"
        titleMb="2"
        description={
          shownConfirm?.kind === "reset"
            ? `为 ${shownConfirm.label} 设置一枚临时密码。现有会话会全部作废，下次登录必须改密码。`
            : shownConfirm?.kind === "delete-role"
              ? "仍有人使用时，服务会拒绝删除该角色。"
              : "现有会话会一并作废；删除后无法恢复。"
        }
        descriptionClassName="break-words"
        direction={{ initial: "column-reverse", sm: "row" }}
        cancelLabel="取消"
        cancelVariant="outline"
        confirm={{
          label: destructive.isPending
            ? "处理中…"
            : shownConfirm?.kind === "reset"
              ? "重置密码"
              : shownConfirm?.kind === "delete-role"
                ? "删除角色"
                : "删除用户",
          color: shownConfirm?.kind === "reset" ? "gray" : "red",
          highContrast: shownConfirm?.kind === "reset",
          disabled: destructive.isPending || (confirm?.kind === "reset" && resetPassword === ""),
          onClick: () => { if (confirm !== null) destructive.mutate({ target: confirm, password: resetPassword }); },
        }}
      >
        {shownConfirm?.kind === "reset" ? (
          <div className="mt-4 flex flex-col gap-1.5">
            <Text as="label" htmlFor="reset-password" size="2" weight="medium">临时密码</Text>
            <TextField.Root id="reset-password" type="password" size={{ initial: "3", sm: "2" }} className="min-w-0 w-full" autoComplete="new-password" value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} />
          </div>
        ) : null}
        {destructive.error === null ? null : (
          <div className="mt-4">
            <FeedbackCallout feedback={{ text: destructive.error.message, error: true }} />
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}

/** 仓库多选。分配的是仓库注册表里的全部仓库,勾了哪些就是这个人能看见的。 */
function RepoChecklist({ repos, selected, disabled, onToggle }: { repos: readonly AssignableRepo[]; selected: readonly number[]; disabled: boolean; onToggle: (repoId: number) => void }) {
  if (repos.length === 0) {
    return <Text as="p" size="2" color="gray">尚未注册仓库。注册后即可分配。</Text>;
  }
  return (
    // 宽度跟着弹窗走,长仓库名在行内截断。
    <div className="flex max-h-56 w-0 min-w-full flex-col gap-0.5 overflow-y-auto overscroll-contain rounded-lg border border-line p-1.5">
      {repos.map((repo) => (
        <Text as="label" key={repo.repoId} size="2" className="flex min-h-9 cursor-pointer items-center gap-2 rounded-sm px-2 hover:bg-sunken has-disabled:cursor-not-allowed has-disabled:opacity-70">
          <Checkbox
            size="2"
            checked={selected.includes(repo.repoId)}
            disabled={disabled}
            onCheckedChange={() => onToggle(repo.repoId)}
          />
          <span className="min-w-0 truncate">{repo.owner}/{repo.repo}</span>
        </Text>
      ))}
    </div>
  );
}

/** `roles` 与 `repos` 只有 `kind="user"` 那一档要:新建角色时两样都用不上。 */
function CreateDialog({ kind, open, busy, error, roles = [], repos, trigger, onOpen, onClose, onUser, onRole }: { kind: "user" | "role"; open: boolean; busy: boolean; error: Error | null; roles?: readonly Role[]; repos?: readonly AssignableRepo[]; trigger: ReactNode; onOpen: () => void; onClose: () => void; onUser: (input: NewUser) => void; onRole: (name: string) => void }) {
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [pickedRoleId, setPickedRoleId] = useState<number | null>(null);
  const [repoIds, setRepoIds] = useState<number[]>([]);
  const [name, setName] = useState("");
  // 选中的角色可能刚被别人删掉:列表重取之后不在了,就当没选。
  const roleId = roles.some((role) => role.id === pickedRoleId) ? pickedRoleId : null;
  const submit = (event: FormEvent): void => { event.preventDefault(); if (kind === "user") onUser({ username, displayName, password, roleId, repoIds: registeredRepoIds(repoIds, repos ?? []) }); else if (kind === "role") onRole(name); };
  useEffect(() => {
    if (open) return;
    setUsername("");
    setDisplayName("");
    setPassword("");
    setPickedRoleId(null);
    setRepoIds([]);
    setName("");
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => { if (nextOpen) onOpen(); else onClose(); }}>
      <Dialog.Trigger>{trigger}</Dialog.Trigger>
      <Dialog.Content maxWidth="440px" maxHeight="calc(100dvh - 2rem)" size={{ initial: "2", sm: "3" }}>
        <form onSubmit={submit} className="flex flex-col gap-4" aria-busy={busy}>
          <div className="pr-9">
            <Dialog.Title size="4" mb="2">{kind === "user" ? "新建用户" : "新建角色"}</Dialog.Title>
            <Dialog.Description size="2" color="gray">{kind === "user" ? "首次登录必须修改密码。" : "角色初始不包含任何权限，创建后在下方逐项开启。"}</Dialog.Description>
          </div>
          {kind === "user" ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Text as="label" htmlFor="new-username" size="2" weight="medium">用户名</Text>
                <TextField.Root id="new-username" size={{ initial: "3", sm: "2" }} className="min-w-0 w-full" autoFocus value={username} onChange={(event) => setUsername(event.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Text as="label" htmlFor="new-display-name" size="2" weight="medium">显示名</Text>
                <TextField.Root id="new-display-name" size={{ initial: "3", sm: "2" }} className="min-w-0 w-full" value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="可留空" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Text as="label" htmlFor="new-password" size="2" weight="medium">临时密码</Text>
                <TextField.Root id="new-password" type="password" size={{ initial: "3", sm: "2" }} className="min-w-0 w-full" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Text as="label" htmlFor="new-user-role" size="2" weight="medium">角色</Text>
                <Select.Root
                  size={{ initial: "3", sm: "2" }}
                  value={roleId === null ? "unassigned" : String(roleId)}
                  disabled={busy}
                  onValueChange={(value) => setPickedRoleId(value === "unassigned" ? null : Number(value))}
                >
                  {/* `w-0 min-w-full`:宽度跟着弹窗走,长角色名在触发器里截断,不把窄屏的弹窗撑出视口。 */}
                  <Select.Trigger id="new-user-role" className="w-0 min-w-full" />
                  <Select.Content position="popper">
                    <Select.Item value="unassigned">未分配角色</Select.Item>
                    {roles.map((role) => (
                      <Select.Item key={role.id} value={String(role.id)}>{role.name}</Select.Item>
                    ))}
                  </Select.Content>
                </Select.Root>
              </div>
              {/* 勾选组不是单个控件,标签靠 `aria-labelledby` 挂在整组上。 */}
              <div className="flex flex-col gap-1.5" role="group" aria-labelledby="new-user-repos-label">
                <Text as="span" id="new-user-repos-label" size="2" weight="medium">分配仓库</Text>
                <RepoChecklist
                  repos={repos ?? []}
                  selected={repoIds}
                  disabled={busy}
                  onToggle={(repoId) => setRepoIds((current) => toggleRepoId(current, repoId))}
                />
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Text as="label" htmlFor="new-role-name" size="2" weight="medium">角色名</Text>
              <TextField.Root id="new-role-name" size={{ initial: "3", sm: "2" }} className="min-w-0 w-full" autoFocus value={name} onChange={(event) => setName(event.target.value)} />
            </div>
          )}
          <FeedbackCallout feedback={error === null ? null : { text: error.message, error: true }} />
          <Flex gap="3" justify="end" direction={{ initial: "column-reverse", sm: "row" }}>
            <Dialog.Close><Button type="button" variant="outline" color="gray" size={{ initial: "4", sm: "2" }}>取消</Button></Dialog.Close>
            <Button type="submit" variant="solid" size={{ initial: "4", sm: "2" }} disabled={busy || (kind === "user" ? username === "" || password === "" : name === "")}>{busy ? "创建中…" : "创建"}</Button>
          </Flex>
        </form>
        <div className="absolute top-3 right-3">
          <Tooltip content="关闭新建窗口">
            <Dialog.Close>
              <IconButton
                variant="ghost"
                color="gray"
                size={{ initial: "3", sm: "1" }}
                className="pointer-coarse:box-border"
                aria-label="关闭新建窗口"
              >
                <Cross2Icon aria-hidden />
              </IconButton>
            </Dialog.Close>
          </Tooltip>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
