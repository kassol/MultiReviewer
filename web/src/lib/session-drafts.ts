/**
 * 会话输入区那段没发出去的文字,按会话 id 存。切走再回来、刷新都还在;只存文字,图片、附件与
 * 发送模式不存。
 *
 * 屏幕上那一份就读这里(`useSyncExternalStore`),不另有组件自己的一份:发送途中人可能已经切去
 * 别的会话,受理或失败的结果落在这里,回来时看到的与存着的不会是两样。
 *
 * 内存是准的,`sessionStorage` 只为刷新留一份:读写它抛错(隐私模式、超额)时不声张,输入照常。
 */

/** 键的拼法。前缀归这一处专用:登出时按它找出全部草稿。 */
const KEY_PREFIX = "agent-session-draft:";

export function draftKey(sessionId: number): string {
  return `${KEY_PREFIX}${sessionId}`;
}

/**
 * 执行中发的那条留在输入框里等受理,人可能接着往下打。受理之后去掉发出去的那一段,留下后打的;
 * 开头已经对不上(人改过前文)就整段留着,删哪几个字猜不出来。
 */
export function draftAfterAccepted(draft: string, sent: string): string {
  const text = draft.trimStart();
  return text.startsWith(sent) ? text.slice(sent.length).trimStart() : draft;
}

/** 发送失败,发出去的那段放回输入框;等待时又打了字的接在它下一行。 */
export function draftAfterFailed(draft: string, sent: string): string {
  return draft === "" ? sent : `${sent}\n${draft}`;
}

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** `open` 每次现取:隐私模式下连读 `window.sessionStorage` 这一下都会抛。 */
export function createDraftStore(open: () => DraftStorage) {
  const drafts = new Map<number, string>();
  /** 已经从输入框清走、还没有受理结果的那一段。 */
  const sending = new Map<number, string>();
  const listeners = new Set<() => void>();
  const attempt = <T>(run: (storage: DraftStorage) => T): T | undefined => {
    try {
      return run(open());
    } catch {
      return undefined;
    }
  };

  const read = (sessionId: number): string => {
    const known = drafts.get(sessionId);
    if (known !== undefined) return known;
    const stored = attempt((storage) => storage.getItem(draftKey(sessionId))) ?? "";
    drafts.set(sessionId, stored);
    return stored;
  };

  const write = (sessionId: number, draft: string): void => {
    drafts.set(sessionId, draft);
    const sent = sending.get(sessionId);
    // 还没受理就刷新,那一段算没发出去:存的那一份带着它。
    const kept = sent === undefined ? draft : draftAfterFailed(draft, sent);
    const key = draftKey(sessionId);
    const saved = attempt((storage) => {
      if (kept === "") storage.removeItem(key);
      else storage.setItem(key, kept);
      return true;
    });
    // 存不下新的(超额)时旧的也不留:刷新后冒出一段过时的话,比空着更误导人。
    if (saved === undefined) attempt((storage) => storage.removeItem(key));
    listeners.forEach((listener) => listener());
  };

  return {
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    write,
    /** 空闲时发送:输入框当场清空,那一段先记着等结果。 */
    take: (sessionId: number, sent: string): void => {
      sending.set(sessionId, sent);
      write(sessionId, "");
    },
    accepted: (sessionId: number, sent: string): void => {
      const draft = read(sessionId);
      write(sessionId, sending.delete(sessionId) ? draft : draftAfterAccepted(draft, sent));
    },
    /** 只放回还记着的那一段:等结果时人已经登出的话它跟着清掉了,不能再冒出来。 */
    failed: (sessionId: number): void => {
      const sent = sending.get(sessionId);
      if (sent === undefined) return;
      sending.delete(sessionId);
      write(sessionId, draftAfterFailed(read(sessionId), sent));
    },
    /** 会话没了,它的草稿跟着走。 */
    drop: (sessionId: number): void => {
      sending.delete(sessionId);
      write(sessionId, "");
    },
    /** 换人之前全部清掉,包括刷新之前存下、这一次还没读过的。 */
    clear: (): void => {
      drafts.clear();
      sending.clear();
      attempt((storage) => {
        const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
        for (const key of keys) if (key?.startsWith(KEY_PREFIX)) storage.removeItem(key);
      });
      listeners.forEach((listener) => listener());
    },
  };
}

export const sessionDrafts = createDraftStore(() => window.sessionStorage);
