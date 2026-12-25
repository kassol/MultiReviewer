/**
 * Agent 会话详情(`GET /agent-sessions/{id}`)里 `wrote` 那一格的响应契约:这个会话写进产品
 * tracker 的 spec 与票(issue #366)。只有类型,理由见 `stages.ts` 的文件头。
 */
export type AgentSessionWrote = {
  specs: { id: number; title: string }[];
  /** `specId` 是票所属的 spec:产品页按 spec 展开,没有它点票只能落到 tracker 列表上。 */
  tickets: { id: number; title: string; specId: number }[];
};
