# MultiReviewer 的运行镜像。
#
# 选 slim(Debian/glibc)而非 alpine:依赖树里带平台专属的预编译产物,musl 下的解析
# 没有验证过,而镜像大小在这里不值得拿正确性去换。

# ── 前端构建阶段 ──────────────────────────────────────────────────────────
# 产物是纯静态文件,Vite 与 React 全套只活在这一层,不进运行镜像。dist 不进版本库,
# 每次构建镜像时在这里生成。
FROM node:24-slim AS webbuild
RUN npm install -g pnpm@11.21.0 \
 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --filter @multireviewer/web
COPY web ./web
# 面板与服务端共用的响应契约(issue #426)。`web/` 之外的唯一一份源码:它只有类型,
# esbuild 会把 `import type` 整句抹掉,但拷进来才不用指望这一点——哪天契约里多一个值,
# 这一层照样构建得起来。
COPY src/contracts ./src/contracts
RUN pnpm --filter @multireviewer/web build \
 && rm -rf "$(pnpm store path)" /root/.cache /root/.npm

# ── fd ───────────────────────────────────────────────────────────────────
# Pi 的 find 工具 spawn fd 时固定带 `--no-require-git`,那是 fd 8.7.0 加的参数;Debian
# bookworm 的 fd-find 是 8.6,每次调用都以 unexpected argument 失败。这里从 fd 的
# release 取一份静态 musl 二进制,版本钉死,按目标架构选包(交叉构建 amd64 时 dpkg
# 报的是目标架构)。
FROM node:24-slim AS fd
ARG FD_VERSION=10.5.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && case "$(dpkg --print-architecture)" in \
      amd64) triple=x86_64-unknown-linux-musl ;; \
      arm64) triple=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/sharkdp/fd/releases/download/v${FD_VERSION}/fd-v${FD_VERSION}-${triple}.tar.gz" \
    | tar -xz -C /tmp \
 && install -m 0755 "/tmp/fd-v${FD_VERSION}-${triple}/fd" /usr/local/bin/fd \
 && /usr/local/bin/fd --version

# ── 运行镜像 ─────────────────────────────────────────────────────────────
FROM node:24-slim

# 工作副本靠 git 命令准备(`src/git/worktree.ts` 直接 execFile "git"),基础镜像里没有
# 它。ca-certificates 是访问 Gitea 与各家模型 HTTPS 接口所需。
#
# ripgrep 与 fd 供 Reviewer 的 grep / find 工具用。缺了这两个二进制,Pi 会先去
# GitHub 下载,容器里下不动就各卡满 120 秒的超时再报 could not be downloaded,一轮
# Review Run 白等约 4 分钟。Pi 的工具查找按 ["fd", "fdfind"] 两个名字依次探测
# (pi-coding-agent 的 utils/tools-manager.js),`/usr/local/bin/fd` 从上面那一层拷来。
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
 && rm -rf /var/lib/apt/lists/*
COPY --from=fd /usr/local/bin/fd /usr/local/bin/fd

# 版本钉死到产出 pnpm-lock.yaml 的那一个,免得 lockfile 版本对不上。
RUN npm install -g pnpm@11.21.0 \
 && npm cache clean --force

WORKDIR /app

# 依赖层单独一层,只在依赖清单变化时才重装。web 的 package.json 要在场让 workspace
# 解析得开,--filter 限定只装服务端的运行时依赖——react 全家不进运行镜像。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
#
# pi-env 带着八个平台的程序,用到的只有传进 Deskbox 沙箱的那一个(沙箱恒为 linux-x64),其余约 45 MB 删掉。
RUN pnpm install --prod --frozen-lockfile --filter multireviewer \
 && find node_modules/.pnpm -path '*/pi-env/bin/pi-env-*' -prune ! -name pi-env-linux-x64 -exec rm -rf {} + \
 && rm -rf "$(pnpm store path)" /root/.cache /root/.npm

# 源码由 Node 直接运行,无构建步骤,拷进去就能跑。前端只要构建产物。
#
# vendor/ 是随镜像发的会话 skill(issue #364):Agent 会话开起来时按用途拷进那次会话的临时
# agentDir。升级 skill 就是重拷一遍 vendor/ 再出一版镜像,运行时不联网取。
COPY src ./src
COPY vendor ./vendor
# 迁移文件(ADR 0036):服务启动时在监听之前跑它们,镜像里必须有。
COPY drizzle ./drizzle
COPY --from=webbuild /app/web/dist ./web/dist

# 数据落这两处,compose 把宿主机目录绑上来。库本身不在这里:PostgreSQL 由部署方提供,
# 连接串经 `.env` 的 MULTIREVIEWER_DATABASE_URL 进来(ADR 0036)。
ENV MULTIREVIEWER_DATA_DIR=/data \
    MULTIREVIEWER_CACHE_DIR=/data/worktrees \
    MULTIREVIEWER_PANEL_DIST=/app/web/dist \
    MULTIREVIEWER_PORT=3000

# 容器内固定监听 3000,对外映射哪个端口由 compose 决定。
EXPOSE 3000

# 审查读的是半可信的 PR 代码,不用 root 跑。node 镜像自带这个用户,uid/gid 都是 1000。
# compose 会用 `user:` 覆盖成宿主机上那个部署用户的 uid,绑进来的目录因此天然可写。
# 实测在没有 passwd 条目的 uid 下照常工作:HOME 落到 /,而本服务不写 HOME。
USER node

CMD ["node", "src/main.ts"]
