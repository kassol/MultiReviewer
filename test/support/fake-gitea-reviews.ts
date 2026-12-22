/**
 * 只有 review 那几个端点的假 Gitea,有状态:评论逐条挂到本账号的 PENDING 草稿上,最后才
 * 提交,与 1.26 的 `CreatePullReview` 同一个顺序。发布中断留下什么,由 `faults` 逐次指定。
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type FakeComment = { id: number; path: string; position: number; body: string };
type FakeReview = {
  id: number;
  state: "PENDING" | "COMMENT";
  body: string;
  commit_id: string;
  comments: FakeComment[];
};

/**
 * 一次写请求的中断方式:先写下 `writes` 条(省略即全部),`submits` 决定草稿提交了没有,
 * 再回 `status`。
 */
export type PublishFault = { status: number; writes?: number; submits?: boolean };

export type FakeGiteaReviews = {
  url: string;
  reviews: FakeReview[];
  /** 收到的写请求,按先后。 */
  posts: { path: string; body: string; comments: number }[];
  /** 接下来几次写请求各自怎么断,undefined 即那一次正常;用完即恢复正常。 */
  faults: (PublishFault | undefined)[];
  /** 列 review 的端点回这个状态码,模拟读不回来。 */
  listStatus: number;
  /** 每次列 review 时先跑它,模拟 Gitea 在代理断开之后还在往下写。 */
  onList: (() => void) | undefined;
  close(): void;
};

type PostedReview = {
  body: string;
  commit_id?: string;
  comments?: { path: string; new_position: number; body: string }[];
};

export async function startFakeGiteaReviews(): Promise<FakeGiteaReviews> {
  let nextId = 1;
  const state: Omit<FakeGiteaReviews, "url" | "close"> = {
    reviews: [],
    posts: [],
    faults: [],
    listStatus: 200,
    onList: undefined,
  };
  const draft = (commitId: string): FakeReview => {
    const existing = state.reviews.find((review) => review.state === "PENDING");
    if (existing !== undefined) return existing;
    const created: FakeReview = {
      id: nextId++,
      state: "PENDING",
      body: "",
      commit_id: commitId,
      comments: [],
    };
    state.reviews.push(created);
    return created;
  };

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "", "http://localhost");
    const match = /\/pulls\/\d+\/reviews(?:\/(\d+)(\/comments)?)?$/.exec(url.pathname);
    if (match === null) return reply(404, {});
    const target = state.reviews.find((review) => review.id === Number(match[1]));

    if (req.method === "GET") {
      if (match[2] !== undefined) {
        return reply(
          target === undefined ? 404 : 200,
          target?.comments.map((comment) => ({
            ...comment,
            html_url: `https://gitea.example.test/c/${comment.id}`,
            resolver: null,
          })),
        );
      }
      if (state.listStatus !== 200) return reply(state.listStatus, {});
      if (url.searchParams.get("page") !== "1") return reply(200, []);
      state.onList?.();
      return reply(
        200,
        state.reviews.map(({ comments, ...review }) => ({
          ...review,
          comments_count: comments.length,
        })),
      );
    }

    const posted = JSON.parse(Buffer.concat(chunks).toString("utf8")) as PostedReview;
    const comments = posted.comments ?? [];
    state.posts.push({ path: url.pathname, body: posted.body, comments: comments.length });
    // 两个端点都拒绝「既没有正文、请求里也没带评论」。提交草稿那一个看不见草稿里已有的
    // 评论,后续批次给空正文因此必然 422。
    if (posted.body.trim() === "" && comments.length === 0) {
      return reply(422, { message: "review event COMMENT requires a body or a comment" });
    }
    const fault = state.faults.shift();
    if (fault !== undefined && fault.status < 500) return reply(fault.status, { message: "拒绝" });
    const review = target ?? draft(posted.commit_id ?? "");
    if (target !== undefined && target.state !== "PENDING") return reply(422, {});
    for (const comment of comments.slice(0, fault?.writes ?? comments.length)) {
      review.comments.push({
        id: nextId++,
        path: comment.path,
        position: comment.new_position,
        body: comment.body,
      });
    }
    if (fault === undefined || fault.submits === true) {
      review.state = "COMMENT";
      review.body = posted.body;
    }
    if (review.comments.length === 0 && review.state === "PENDING") {
      state.reviews.splice(state.reviews.indexOf(review), 1);
    }
    return fault === undefined ? reply(200, { id: review.id }) : reply(fault.status, {});
  });
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(state, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
}
