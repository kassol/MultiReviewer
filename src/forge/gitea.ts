import {
  PublishError,
  PublishUncertainError,
  reviewCommentKey,
  type ChangedFile,
  type ChangedFileStatus,
  type CloneCredentials,
  type ExistingReviewComment,
  type Forge,
  type NewPullRequest,
  type PublishedReviewComment,
  type PullRequest,
  type PullRequestRef,
  type Reaction,
  type RepoRef,
  type Repository,
  type ReviewCommentDraft,
  type ReviewDraft,
} from "./forge.ts";

/**
 * Gitea 的 Forge 实现,也是本项目的目标部署平台。
 *
 * 端点与字段名的依据全部取自 go-gitea/gitea 的 `release/v1.26` 分支,逐处标注在下方。
 * 猜错字段名的后果是评论发不出去或挂错位置,因此这里不容许"看起来合理"的写法。
 *
 * 每一次调用都携带凭据,读取类调用也不例外:目标实例要求登录后才能调用 API,
 * 匿名请求连 `GET /api/v1/version` 都会被拒(ADR 0002)。
 */

const PAGE_SIZE = 100;

/**
 * 一次提交最多带多少条行级评论(ADR 0037)。Gitea 在一个请求里逐条建评论,线上实测每秒约
 * 六条;一次全发会撞上反向代理的 60 秒超时,这个数让单批停在十秒上下。
 */
const REVIEW_BATCH_SIZE = 50;

/** 一批最多发几次,头一次也算。每次重发之前都先对账。 */
const PUBLISH_ATTEMPTS = 3;

/** 对账时两次读评论数之间隔多久,以及最多等几次。五秒足够看出 Gitea 还在不在往下写。 */
const SETTLE_INTERVAL_MS = 5_000;
const SETTLE_MAX_POLLS = 12;

/** 单独提交一份后续批次的草稿时给的正文,Gitea 不收空的。 */
const CONTINUED_REVIEW_BODY = "MultiReviewer 审查结果(续)";

/** `ReviewStateType` 里草稿的那一档。草稿只有它的作者读得到。 */
const PENDING = "PENDING";

/**
 * 社区版下限 1.26.0,企业版下限 26.0.0。
 *
 * `/pulls/comments/{id}/resolve` 与 `/unresolve` 自社区版 1.26.0 才提供
 * (`release/v1.25` 的 `routers/api/v1/api.go` 里没有这两条路由),而 Disposition
 * 整个建立在这对端点上。企业版另起一套版本号,官方规则是社区版 `v1.X.Y` 对应企业版
 * `vX.Y.*`,故下限换算为 26.0.0。
 */
const MIN_COMMUNITY_MINOR = 26;
const MIN_ENTERPRISE_MAJOR = 26;

export type GiteaForgeOptions = {
  /** 实例根地址,例如 `https://gitea.example.com`。末尾有没有斜杠都行。 */
  baseUrl: string;
  /** bot 账号的 scoped PAT(ADR 0005)。 */
  token: string;
  /** 对账时的等待,省略即真的等。测试注入它,免得每条用例都等满那几秒。 */
  sleep?: (ms: number) => Promise<void>;
};

function apiRoot(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/v1`;
}

/**
 * Gitea 明确回了错误状态。与 `fetch` 自己抛出来的那一类(没有响应)分开:发布 review
 * 时 4xx 说明 Gitea 拒绝了它,其余的都要先对账才知道写了多少(ADR 0037)。
 */
class GiteaResponseError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GiteaResponseError";
    this.status = status;
  }
}

/**
 * 发一次 Gitea API 请求。`gitea-hooks.ts` 的 hook 管理模块也用它,因此导出。
 *
 * `allow` 里的状态码不当失败抛出,原样返回给调用方判读——「删 hook 回 404 算成功」
 * 这类语义在调用点决定,这里只负责把确定的失败变成异常。
 *
 * `Authorization: token <PAT>` 是 Gitea 认的两种前缀之一(另一种是 `Bearer`),见
 * `modules/auth/httpauth/httpauth.go` 的 `ParseAuthorizationHeader`:
 * `util.AsciiEqualFold(parts[0], "token") || util.AsciiEqualFold(parts[0], "bearer")`。
 */
export async function request(
  options: GiteaForgeOptions,
  method: string,
  path: string,
  body?: unknown,
  allow: readonly number[] = [],
): Promise<Response> {
  const response = await fetch(`${apiRoot(options.baseUrl)}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "user-agent": "multireviewer",
      authorization: `token ${options.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok && !allow.includes(response.status)) {
    // 只带方法、路径与响应体。凭据在请求头里,不会出现在这三者中的任何一个。
    // 响应体截断:一次 review 的全部评论正文被回显会把日志淹掉。
    const detail = await response.text();
    throw new GiteaResponseError(
      `Gitea ${method} ${path} failed: ${response.status} ${detail.slice(0, 500)}`,
      response.status,
    );
  }
  return response;
}

export async function requestJson<T>(
  options: GiteaForgeOptions,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return (await request(options, method, path, body)).json() as Promise<T>;
}

/**
 * 服务启动时检查实例版本,不合格就带上原因报错。
 *
 * `GET /api/v1/version` 返回 `{"version": setting.AppVer}`
 * (`routers/api/v1/misc/version.go`,`modules/structs/miscellaneous.go` 的 `ServerVersion`)。
 *
 * 企业版返回的是自家的版本号:对企业版 26.4.4 实测,这个端点读到 `26.4.4` 而非对应
 * 的社区版 `1.26.4`。同一次实测里匿名调用它得到 403,读取类调用同样要带凭据。
 *
 * 版本号解析不出来时放行。把一个合规实例挡在门外比漏检更糟,只挡确定不合格的。
 */
export async function assertSupportedVersion(options: GiteaForgeOptions): Promise<void> {
  const { version } = await requestJson<{ version: string }>(options, "GET", "/version");

  const parsed = /^(\d+)\.(\d+)/.exec(version.trim());
  if (parsed === null) return;
  const major = Number(parsed[1]);
  const minor = Number(parsed[2]);
  const supported =
    major === 1 ? minor >= MIN_COMMUNITY_MINOR : major >= MIN_ENTERPRISE_MAJOR;
  if (supported) return;

  throw new Error(
    `Gitea 版本 ${version} 过低:需要社区版 1.26.0 或企业版 26.0.0 以上。` +
      `本工具用 review 评论的 resolve 状态承载 Disposition,` +
      `而 resolve / unresolve 两个端点自该版本才提供。`,
  );
}

export function createGiteaForge(options: GiteaForgeOptions): Forge {
  const repoPath = (ref: RepoRef): string => `/repos/${ref.owner}/${ref.repo}`;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return {
    async getRepository(ref: RepoRef): Promise<Repository> {
      // `GET /repos/{owner}/{repo}`,`routers/api/v1/api.go` 的 `/repos/{username}/{reponame}`
      // 组上 `m.Combo("").Get(reqAnyRepoReader(), repo.Get)`,见 `routers/api/v1/repo/repo.go`
      // 的 `Get`(swagger `repoGet`)。响应是 `modules/structs/repo.go:50` 的 `Repository`,
      // clone 地址在 `CloneURL string json:"clone_url"` 上——与 PR 那条路读的
      // `base.repo.clone_url` 是同一个字段。
      const repository = await requestJson<{ clone_url: string; default_branch: string }>(
        options,
        "GET",
        repoPath(ref),
      );
      return { cloneUrl: repository.clone_url, defaultBranch: repository.default_branch };
    },

    async getPullRequest(ref: PullRequestRef): Promise<PullRequest> {
      // `modules/structs/pull.go` 的 `PullRequest`:`Index int64 json:"number"`、
      // `Title string json:"title"`、`Draft bool json:"draft"`、`Base/Head *PRBranchInfo`;
      // `PRBranchInfo` 的 `Sha string json:"sha"` 与 `Repository *Repository json:"repo"`。
      const pr = await requestJson<{
        number: number;
        title: string;
        body?: string | null;
        user?: { login?: string } | null;
        draft: boolean;
        base: { sha: string; repo: { clone_url: string } };
        head: { sha: string };
      }>(options, "GET", `${repoPath(ref)}/pulls/${ref.number}`);

      return {
        number: pr.number,
        title: pr.title,
        // `PullRequest.Body string json:"body"`。空正文与读不回正文同为「没有意图可读」。
        ...(pr.body === undefined || pr.body === null || pr.body === ""
          ? {}
          : { body: pr.body }),
        // `PullRequest.Poster *User json:"user"`,`User.UserName string json:"login"`。
        ...(pr.user?.login ? { author: pr.user.login } : {}),
        draft: pr.draft,
        baseSha: pr.base.sha,
        headSha: pr.head.sha,
        // 始终 clone base 仓库,与 GitHub 实现一致。
        cloneUrl: pr.base.repo.clone_url,
      };
    },

    async isPullRequestClosed(ref: PullRequestRef): Promise<boolean> {
      // `PullRequest.State StateType json:"state"`,取 `open` / `closed`,已合并的也是 `closed`。
      const pr = await requestJson<{ state: string }>(
        options,
        "GET",
        `${repoPath(ref)}/pulls/${ref.number}`,
      );
      return pr.state === "closed";
    },

    async listChangedFiles(ref: PullRequestRef): Promise<ChangedFile[]> {
      const files: ChangedFile[] = [];
      // `GET /repos/{owner}/{repo}/pulls/{index}/files`,分页参数 `page`(1 起)与
      // `limit`,见 `routers/api/v1/repo/pull.go` 的 `GetPullRequestFiles`。
      // 终止条件是「读到空页」而不是「不满一页」:实例的 `API.MAX_RESPONSE_ITEMS`
      // (默认 50)会把 limit 钳下去,恰好钳制值一页时「不满一页」会提前停,
      // 后续文件静默丢失。下面两处 review 列表同理。
      for (let page = 1; ; page += 1) {
        const batch = await requestJson<
          { filename: string; status: string; previous_filename?: string | null }[]
        >(
          options,
          "GET",
          `${repoPath(ref)}/pulls/${ref.number}/files?page=${page}&limit=${PAGE_SIZE}`,
        );
        if (batch.length === 0) break;
        for (const file of batch) {
          files.push({ path: file.filename, status: normalizeStatus(file.status) });
          // 改名的旧路径也要进清单(issue #276):Gitea 的 `renamed` 条目只落新路径,
          // 旧路径按 CONTEXT.md 的定义就是删除(base 里有、比较项里没有),漏了它,
          // 落在旧路径上的历史 Finding 会被判成「文件已回退」。`ChangedFile.PreviousFilename`
          // 见 `modules/structs/repo_file.go`。
          // 本地 diff 那一侧关了重命名检测,改名本来就是删除加新增两条,这里补出来的正是
          // 缺的那一条,两条来源因此同形。可审文件集与分批不受影响:`reviewableFiles`
          // 滤掉 removed;落库的 `changed_files` 数也取过滤之后的那份。
          if (file.status === "renamed" && file.previous_filename) {
            files.push({ path: file.previous_filename, status: "removed" });
          }
        }
      }
      return files;
    },

    async createReview(
      ref: PullRequestRef,
      draft: ReviewDraft,
      { resume = false }: { resume?: boolean } = {},
    ): Promise<PublishedReviewComment[]> {
      // `CreatePullReviewOptions` 与 `CreatePullReviewComment`,见
      // `modules/structs/pull_review.go`。`event` 的合法取值是同文件里的
      // `ReviewStateType` 常量,COMMENT 不阻断合并。
      const reviewsPath = `${repoPath(ref)}/pulls/${ref.number}/reviews`;
      const wanted = new Set(draft.comments.map(reviewCommentKey));
      // 已经随某份已提交的 review 发出去的,按评论身份归一份。还挂在草稿里的不算:那些
      // 只有本账号看得见。
      const published = new Map<string, PublishedReviewComment>();
      const isPublished = (comment: ReviewCommentDraft): boolean =>
        published.has(reviewCommentKey(comment));
      const uncertain = (message: string, reviewId?: number): PublishUncertainError =>
        new PublishUncertainError(
          message,
          reviewId === undefined ? undefined : String(reviewId),
          [...published.values()],
        );

      const readComments = async (reviewId: number): Promise<PublishedReviewComment[]> =>
        (
          await requestJson<GiteaReviewComment[]>(
            options,
            "GET",
            `${reviewsPath}/${reviewId}/comments`,
          )
        )
          // 与 `listReviewComments` 同一道过滤:挂在旧文件一侧的评论对应不到 head
          // commit 里的行。本工具只发 `new_position`,这里正常不会命中。
          .filter((comment) => comment.position !== 0)
          .map((comment) => ({
            path: comment.path,
            line: comment.position,
            body: comment.body,
            id: String(comment.id),
            // `HTMLURL string json:"html_url"`,同一个 `PullReviewComment` 结构体。
            htmlUrl: comment.html_url,
          }));
      const absorb = (comments: readonly PublishedReviewComment[]): void => {
        for (const comment of comments) {
          const key = reviewCommentKey(comment);
          if (wanted.has(key)) published.set(key, comment);
        }
      };

      const listReviews = async (): Promise<GiteaReview[]> => {
        const reviews: GiteaReview[] = [];
        for (let page = 1; ; page += 1) {
          const batch = await requestJson<GiteaReview[]>(
            options,
            "GET",
            `${reviewsPath}?page=${page}&limit=${PAGE_SIZE}`,
          );
          if (batch.length === 0) return reviews;
          reviews.push(...batch);
        }
      };

      /**
       * 对账:等评论数稳定,再读回这份草稿里有哪些已经在 Forge 上。
       *
       * 要等是因为代理先断开时 Gitea 那一侧可能还在逐条写,读早了会把正在写的那几条当成
       * 缺的再发一遍。连草稿提没提交一起比:评论写完到提交之间条数已经不动了。
       */
      const reconcile = async (): Promise<Reconciled> => {
        const signature = (reviews: readonly GiteaReview[]): string =>
          reviews.map((r) => `${r.id}:${r.state}:${r.comments_count}`).join(",");
        let reviews = await listReviews();
        for (let polls = 1; ; polls += 1) {
          if (polls > SETTLE_MAX_POLLS) throw new Error("Forge 上的评论数一直没有稳定下来");
          await sleep(SETTLE_INTERVAL_MS);
          const again = await listReviews();
          const settled = signature(again) === signature(reviews);
          reviews = again;
          if (settled) break;
        }
        const found: Reconciled = {
          drafted: new Set(),
          draftId: undefined,
          bodyPosted: reviews.some(
            (r) =>
              r.state !== PENDING &&
              r.commit_id === draft.commitSha &&
              r.body?.trim() === draft.body.trim(),
          ),
        };
        for (const review of reviews) {
          if (review.comments_count === 0) continue;
          const comments = await readComments(review.id);
          if (review.state !== PENDING) {
            absorb(comments);
            continue;
          }
          const ours = comments.map(reviewCommentKey).filter((key) => wanted.has(key));
          if (ours.length === 0) continue;
          found.draftId = review.id;
          for (const key of ours) found.drafted.add(key);
        }
        return found;
      };

      /** 发一批,没拿到成功响应就先对账、只补缺的,直到这一批全部提交或次数用完。 */
      const publishBatch = async (
        batch: readonly ReviewCommentDraft[],
        known?: Reconciled,
      ): Promise<void> => {
        let found = known;
        for (let attempt = 1; ; attempt += 1) {
          const open = batch.filter((comment) => !isPublished(comment));
          const missing = open.filter(
            (comment) => found?.drafted.has(reviewCommentKey(comment)) !== true,
          );
          // 正文随第一次成功的提交一起落地,有任何一条评论发出去了就说明它也发过了。
          // 一条行级评论都没有的那一份没有这个旁证,只能认正文本身。
          const bodyDue =
            draft.body !== "" &&
            (draft.comments.length > 0 ? published.size === 0 : found?.bodyPosted !== true);
          if (open.length === 0 && !bodyDue) return;

          let created: { id: number } | undefined;
          try {
            if (missing.length === 0 && open.length > 0 && found?.draftId !== undefined) {
              // `POST .../reviews/{id}` 提交草稿。空正文在这个端点上一律 422:它按
              // `review.Comments` 判有没有评论,而 `LoadAttributes` 填的是另一个字段
              // `CodeComments`(`pull_review.go` 的 `SubmitPullReview`),因此后续批次
              // 要给一句占位的正文。
              created = await requestJson<{ id: number }>(
                options,
                "POST",
                `${reviewsPath}/${found.draftId}`,
                { body: bodyDue ? draft.body : CONTINUED_REVIEW_BODY, event: "COMMENT" },
              );
            } else {
              created = await requestJson<{ id: number }>(options, "POST", reviewsPath, {
                commit_id: draft.commitSha,
                body: bodyDue ? draft.body : "",
                event: "COMMENT",
                comments: missing.map((c) => ({
                  path: c.path,
                  body: c.body,
                  // `NewLineNum int64 json:"new_position"`,注释写作 "if comment to new file
                  // line or 0"——是新文件里的行号本身,不是 diff 内的偏移。
                  // `routers/api/v1/repo/pull_review.go` 把它编码成带符号的单个 line:
                  // 正数取自 `new_position`,负数取自 `old_position`。本工具只评论 head
                  // commit,因此从不填 `old_position`。
                  new_position: c.line,
                })),
              });
            }
            // 创建端点回的是 `PullReview`(`modules/structs/pull_review.go`),里头只有
            // `comments_count`,没有评论本身,评论 id 与链接因此要按 review id 再取一次。
            // 零行级评论的那一轮不必发这个请求:回来必然是空数组。
            if (batch.length > 0) absorb(await readComments(created.id));
            // 读回的清单里对不上号的那几条不重发:请求成了,它们就在 Forge 上。
            return;
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            // 4xx 是 Gitea 自己拒绝的,重发多少次都一样。5xx 不算:它可能来自代理,也可能
            // 发生在写了一部分评论之后,证明不了 review 未创建(ADR 0037)。
            if (
              created === undefined &&
              error instanceof GiteaResponseError &&
              error.status < 500
            ) {
              throw new PublishError(detail, [...published.values()]);
            }
            const what =
              created === undefined
                ? `Gitea 发布 review 没有拿到成功响应,无法判定是否已创建: ${detail}`
                : `Gitea review ${created.id} 已创建,但读回评论失败: ${detail}`;
            try {
              found = await reconcile();
            } catch (readError) {
              // 没有读回就不重发:此刻不知道 Forge 上有什么,再发可能就是第二份。
              throw uncertain(
                `${what};对账也没读回来: ${
                  readError instanceof Error ? readError.message : String(readError)
                }`,
                created?.id,
              );
            }
            if (created !== undefined) {
              if (batch.every(isPublished)) return;
              throw uncertain(what, created.id);
            }
            if (attempt >= PUBLISH_ATTEMPTS) {
              const bodyKnown = draft.comments.length > 0 || found.bodyPosted;
              if (batch.every(isPublished) && bodyKnown) return;
              throw uncertain(what);
            }
          }
        }
      };

      let known: Reconciled | undefined;
      if (resume) {
        try {
          known = await reconcile();
        } catch (error) {
          throw uncertain(
            `补发前的对账没读回来: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      // 草稿里已有的那些跟着第一批走:下一次提交会把整份草稿一起提交。
      const drafted = draft.comments.filter(
        (c) => !isPublished(c) && known?.drafted.has(reviewCommentKey(c)) === true,
      );
      const rest = draft.comments.filter(
        (c) => !isPublished(c) && known?.drafted.has(reviewCommentKey(c)) !== true,
      );
      await publishBatch([...drafted, ...rest.slice(0, REVIEW_BATCH_SIZE)], known);
      for (let from = REVIEW_BATCH_SIZE; from < rest.length; from += REVIEW_BATCH_SIZE) {
        await publishBatch(rest.slice(from, from + REVIEW_BATCH_SIZE));
      }
      return [...published.values()];
    },

    async listReviewComments(ref: PullRequestRef): Promise<ExistingReviewComment[]> {
      // Gitea 没有「一次列出 PR 全部 review comment」的端点,只能先列 review
      // (`GET .../pulls/{index}/reviews`,分页)再逐个取它的评论
      // (`GET .../reviews/{id}/comments`,一次返回全部,不分页)。
      const comments: ExistingReviewComment[] = [];

      for (let page = 1; ; page += 1) {
        const reviews = await requestJson<{ id: number; comments_count: number }[]>(
          options,
          "GET",
          `${repoPath(ref)}/pulls/${ref.number}/reviews?page=${page}&limit=${PAGE_SIZE}`,
        );
        if (reviews.length === 0) break;

        for (const review of reviews) {
          // 只有正文没有行级评论的 review(人点的 approve 就是)不必再发一次请求。
          if (review.comments_count === 0) continue;
          const batch = await requestJson<GiteaReviewComment[]>(
            options,
            "GET",
            `${repoPath(ref)}/pulls/${ref.number}/reviews/${review.id}/comments`,
          );
          for (const comment of batch) {
            // `services/convert/pull_review.go` 的 `ToPullReviewComment`:内部存的是
            // 带符号的单个 line,`comment.Line < 0` 时填 `original_position`,否则填
            // `position`,两者只有一个非零。`position` 因此是新文件的行号。
            // 挂在旧文件一侧的评论对应不到 head commit 里的行,跳过好过编一个行号。
            if (comment.position === 0) continue;
            comments.push({
              // resolve / unresolve 作用于单条评论,id 取评论自己的。
              id: String(comment.id),
              path: comment.path,
              line: comment.position,
              body: comment.body,
              htmlUrl: comment.html_url,
              // `Resolver *User json:"resolver"` 没有 omitempty,未处置时是 null。
              resolved: comment.resolver !== null,
            });
          }
        }
      }
      return comments;
    },

    async listReviewBodies(ref: PullRequestRef): Promise<string[]> {
      // 与 `listReviewComments` 同一个端点,取的是 review 自己的正文:
      // `modules/structs/pull_review.go` 的 `PullReview` 有 `Body string json:"body"`。
      // 这里不能跟着 `comments_count` 跳过——Finding 全部落在 diff 之外的那一轮发出的
      // 正是「有正文、零行级评论」的 review,而它的正文里就有要匹配的锚点。
      const bodies: string[] = [];

      for (let page = 1; ; page += 1) {
        const reviews = await requestJson<{ body: string }[]>(
          options,
          "GET",
          `${repoPath(ref)}/pulls/${ref.number}/reviews?page=${page}&limit=${PAGE_SIZE}`,
        );
        if (reviews.length === 0) break;
        for (const review of reviews) bodies.push(review.body);
      }
      return bodies;
    },

    async resolveComment(ref: RepoRef, commentId: string): Promise<void> {
      // `POST /repos/{owner}/{repo}/pulls/comments/{id}/resolve`,路径里没有 PR 序号。
      // 返回 204 无正文,因此不解析响应体。
      await request(options, "POST", `${repoPath(ref)}/pulls/comments/${commentId}/resolve`);
    },

    async unresolveComment(ref: RepoRef, commentId: string): Promise<void> {
      await request(
        options,
        "POST",
        `${repoPath(ref)}/pulls/comments/${commentId}/unresolve`,
      );
    },

    async createBranch(ref: RepoRef, branch: string, fromSha: string): Promise<void> {
      // `POST /repos/{owner}/{repo}/branches`,见 `routers/api/v1/api.go` 的
      // `m.Post("", ..., bind(api.CreateBranchRepoOption{}), repo.CreateBranch)` 与
      // `routers/api/v1/repo/branch.go` 的 `CreateBranch`(swagger `repoCreateBranch`),
      // 成功回 201。
      //
      // 请求体是 `modules/structs/repo.go` 的 `CreateBranchRepoOption`:
      // `BranchName string json:"new_branch_name"`、
      // `OldRefName string json:"old_ref_name"`(注释写作 "Name of the old
      // branch/tag/commit to create from",commit sha 因此合法,`CreateBranch` 对它
      // 先试 `GetCommit`)。同结构体里的 `old_branch_name` 已标 Deprecated 且只收
      // 分支名,不用它。
      await request(options, "POST", `${repoPath(ref)}/branches`, {
        new_branch_name: branch,
        old_ref_name: fromSha,
      });
    },

    async deleteBranch(ref: RepoRef, branch: string): Promise<void> {
      // `DELETE /repos/{owner}/{repo}/branches/{branch}`,`branch.go` 的 `DeleteBranch`
      // (swagger `repoDeleteBranch`),成功回 204 无正文。
      //
      // 路由在 `api.go` 里是 `m.Delete("/*", ..., repo.DeleteBranch)`——通配段,分支名
      // 里的斜杠原样留在路径上,转义成 %2F 反而定位不到分支。
      //
      // Gitea 只拦三种:默认分支与仓库配置的 PR target 分支("can not delete default
      // or pull request target branch")、受保护分支、以及仓库是空库或镜像。容器 PR
      // 的两条分支都不属于这些。
      //
      // 404 放行:分支已经不在与刚被删掉是同一个终态。审查完成要连着关 PR 与删两条
      // 分支,中途失败的那次重试会再走一遍前面成功过的步骤,不放行就永远收不了尾。
      await request(options, "DELETE", `${repoPath(ref)}/branches/${branch}`, undefined, [404]);
    },

    async createPullRequest(ref: RepoRef, input: NewPullRequest): Promise<number> {
      // `POST /repos/{owner}/{repo}/pulls`,`api.go` 里是 `/pulls` 组上的
      // `m.Combo("").Post(..., bind(api.CreatePullRequestOption{}), repo.CreatePullRequest)`,
      // 见 `routers/api/v1/repo/pull.go` 的 `CreatePullRequest`(swagger
      // `repoCreatePullRequest`),成功回 201。
      //
      // 请求体是 `modules/structs/pull.go` 的 `CreatePullRequestOption`:`Head`、
      // `Base`、`Title` 三项 `binding:"Required"`,`Body string json:"body"` 可选。
      // 响应是 `PullRequest`,序号在 `Index int64 json:"number"` 上。
      const created = await requestJson<{ number: number }>(
        options,
        "POST",
        `${repoPath(ref)}/pulls`,
        {
          head: input.head,
          base: input.base,
          title: input.title,
          body: input.body,
        },
      );
      return created.number;
    },

    async closePullRequest(ref: PullRequestRef): Promise<void> {
      // `PATCH /repos/{owner}/{repo}/pulls/{index}`,`api.go` 里是 `/pulls/{index}` 组上的
      // `m.Combo("").Patch(..., bind(api.EditPullRequestOption{}), repo.EditPullRequest)`,
      // 见 `pull.go` 的 `EditPullRequest`(swagger `repoEditPullRequest`)。
      //
      // 请求体是 `modules/structs/pull.go` 的 `EditPullRequestOption`,状态在
      // `State *string json:"state"` 上,取 `open` / `closed`。其余字段都是指针或零值
      // 可省,只发 state 就只改状态。
      await request(options, "PATCH", `${repoPath(ref)}/pulls/${ref.number}`, {
        state: "closed",
      });
    },

    async addReaction(ref: PullRequestRef, reaction: Reaction): Promise<void> {
      // PR 在 Gitea 内部就是 issue,reaction 端点因此挂在 `/issues/{index}` 下,
      // 序号与 PR 序号同一个。实测:首次加返回 201,重复加返回 200 且不重复添加,
      // 因此不必先读回再判断。
      await request(options, "POST", `${repoPath(ref)}/issues/${ref.number}/reactions`, {
        content: reaction,
      });
    },

    async removeReaction(ref: PullRequestRef, reaction: Reaction): Promise<void> {
      // 按 content 删,不需要 reaction id(GitHub 那侧才需要)。实测删一个本来就
      // 不存在的 reaction 同样返回 204,因此这个调用是幂等的。
      await request(options, "DELETE", `${repoPath(ref)}/issues/${ref.number}/reactions`, {
        content: reaction,
      });
    },

    async cloneCredentials(_ref: RepoRef): Promise<CloneCredentials> {
      // `services/auth/basic.go`:password 非空且不是 `x-oauth-basic` 时,Gitea 把
      // password 当令牌验证,全程不校验 username 与令牌属主是否一致。username 填一个
      // 固定标识,只为在实例的访问日志里认得出这些请求来自本工具。
      return { username: "multireviewer", password: options.token };
    },
  };
}

/** `modules/structs/pull_review.go` 的 `PullReview`,只取对账要的那几格。 */
type GiteaReview = {
  id: number;
  state: string;
  body?: string;
  commit_id?: string;
  comments_count: number;
};

/** 一次对账读回来的事:草稿里已有哪几条、草稿的 id,以及正文是不是已经提交过。 */
type Reconciled = {
  drafted: Set<string>;
  draftId: number | undefined;
  bodyPosted: boolean;
};

type GiteaReviewComment = {
  id: number;
  path: string;
  position: number;
  body: string;
  html_url: string;
  resolver: unknown;
};

/**
 * `services/convert/convert.go` 里填 `ChangedFile.Status` 的取值全集:
 * `added` / `copied` / `changed` / `unchanged` / `deleted` / `renamed`。
 *
 * 「修改」在 Gitea 是 `changed`、「删除」是 `deleted`,与 GitHub 的 `modified` /
 * `removed` 拼写不同,照抄 GitHub 的分支会把全部修改过的文件误判成新增。
 */
function normalizeStatus(status: string): ChangedFileStatus {
  switch (status) {
    case "added":
    case "copied":
      return "added";
    case "deleted":
      return "removed";
    case "renamed":
      return "renamed";
    default:
      return "modified";
  }
}
