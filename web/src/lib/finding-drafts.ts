/**
 * 「无需处理」那段没提交的原因,按 Finding id 存。侧滑里换条、关掉再打开,列表卡与侧滑里的那
 * 张卡,看到的都是同一份。只在内存里,刷新页面就没有。
 *
 * 有这一条即「填原因那一段展开着」。提交途中人可能已经换到别的 Finding,成功与失败因此也落在
 * 这里,不落在卡片自己的状态上:回来时看得到它还在提交,或者为什么没成。
 */
export type FindingDraft = {
  readonly text: string;
  readonly sending: boolean;
  /** 上一次提交失败的原因。 */
  readonly error: string | null;
};

const EMPTY: FindingDraft = { text: "", sending: false, error: null };

export function createFindingDrafts() {
  const drafts = new Map<number, FindingDraft>();
  const listeners = new Set<() => void>();
  const notify = (): void => listeners.forEach((listener) => listener());
  const drop = (id: number): void => {
    if (drafts.delete(id)) notify();
  };
  /** 只改还在的那一份:等结果时人取消了或登出了,它不能再冒出来。 */
  const change = (id: number, next: Partial<FindingDraft>): void => {
    const draft = drafts.get(id);
    if (draft === undefined) return;
    drafts.set(id, { ...draft, ...next });
    notify();
  };

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** 没展开时是 undefined。没变过的那一份引用不变,别的卡片因此不重渲染。 */
    read: (id: number): FindingDraft | undefined => drafts.get(id),
    open: (id: number): void => {
      if (drafts.has(id)) return;
      drafts.set(id, EMPTY);
      notify();
    },
    write: (id: number, text: string): void => change(id, { text }),
    /**
     * 一次处置请求走到了哪一步。只有「确认无需处理」动草稿:撤回时可能还留着一份(这期间被别人
     * 处置了),撤回之后它要照原样展开着,只是上一次确认失败的原因已经过时,不再显示。
     */
    request: (
      id: number,
      disposition: "resolved" | "unresolved",
      step: "sending" | "succeeded" | Error,
    ): void => {
      if (disposition !== "resolved") {
        if (step === "succeeded" && drafts.get(id)?.error != null) change(id, { error: null });
        return;
      }
      if (step === "sending") change(id, { sending: true, error: null });
      else if (step === "succeeded") drop(id);
      else change(id, { sending: false, error: step.message });
    },
    /** 取消。 */
    drop,
    /** 卡片离开页面:一个字没写的收起来,回来时不用再点一次取消。 */
    leave: (id: number): void => {
      const draft = drafts.get(id);
      if (draft !== undefined && draft.text === "" && !draft.sending) drop(id);
    },
    /** 换人之前全部清掉。 */
    clear: (): void => {
      drafts.clear();
      notify();
    },
  };
}

export const findingDrafts = createFindingDrafts();
