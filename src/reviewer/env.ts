/**
 * 编排进程持有 forge 凭据与全部厂商的模型凭据,而 Reviewer 读取的 PR diff 属于
 * 半可信输入。子进程的环境因此重建而非继承:先剥掉父进程里一切像凭据的变量,
 * 再只放回该 Reviewer 绑定厂商的那一份(ADR 0004)。
 */

/** 变量名命中其一即视为凭据,不传给子进程。 */
const CREDENTIAL_PATTERN = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH)(?:_|$)|^PGPASSWORD$/i;

/**
 * 服务自己的变量整组不传:数据库地址、data 目录、Forge 地址都在这个前缀下,新加的变量因此
 * 默认也到不了子进程。没有放行名单——子进程只读 `MODEL_API_KEY_ENV` 这一个,它由调用方经
 * `vendorEnv` 写入,父进程里的同名值同样不继承。
 */
const SERVICE_PREFIX = "MULTIREVIEWER_";

/** 值是带用户信息的 URL(`scheme://user:pass@host`):数据库地址、DSN 之类,变量名看不出来。 */
const URL_WITH_USERINFO = /^\s*[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;

/** 代理地址允许带用户信息:剥掉它,走代理的部署就连不上模型服务。 */
const PROXY_NAME = /^(?:https?|all)_proxy$/i;

/**
 * Anthropic SDK 的凭据链变量整组不传(`@anthropic-ai/sdk` 的 `core/credentials.js`):
 * `ANTHROPIC_ORGANIZATION_ID`、`ANTHROPIC_FEDERATION_RULE_ID`、`ANTHROPIC_BASE_URL` 这些名字不像凭据,
 * 却能拼出 OIDC 联邦凭据或改掉请求的目标地址。
 */
const ANTHROPIC_PREFIX = "ANTHROPIC_";

/**
 * 模型凭据经这一个固定变量进入子进程,再由 worker 注入 Pi 的运行时。
 * 走环境变量而非 IPC 消息:消息可能被日志或崩溃转储带出去。
 *
 * 例外是 agent-loop 引擎的会话子进程:它可以装几个会话,密钥因此随「打开会话」的消息走
 * (`session-protocol.ts`),它的环境里没有这个变量。
 */
export const MODEL_API_KEY_ENV = "MULTIREVIEWER_MODEL_API_KEY";

/** Deskbox 服务密钥,只进 agent-loop 引擎的会话子进程。那个进程没有本机文件与命令工具,模型碰不到它。 */
export const DESKBOX_TOKEN_ENV = "MULTIREVIEWER_DESKBOX_TOKEN";

/**
 * Pi 默认从 `~/.pi/agent` 读 `auth.json`,那里有宿主机上配置过的每一家厂商的凭据。
 * 剥掉环境变量挡不住它,必须把 Pi 的 agent 目录也指到子进程私有的临时目录。
 */
export const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** 子进程失败文本会经 IPC 回主进程；若下游异常回显请求凭据，先在边界处抹掉。 */
export function redactModelCredential(text: string, credential: string | undefined): string {
  return credential === undefined || credential === "" ? text : text.replaceAll(credential, "[REDACTED]");
}

export function reviewerEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  vendorEnv: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [name, value] of Object.entries(parentEnv)) {
    if (value === undefined) continue;
    if (CREDENTIAL_PATTERN.test(name)) continue;
    if (name.startsWith(ANTHROPIC_PREFIX) || name.startsWith(SERVICE_PREFIX)) continue;
    if (URL_WITH_USERINFO.test(value) && !PROXY_NAME.test(name)) continue;
    env[name] = value;
  }

  // 显式给定的厂商凭据最后写入,父进程里的同名陈旧值不得覆盖它。
  for (const [name, value] of Object.entries(vendorEnv)) {
    env[name] = value;
  }

  return env;
}
