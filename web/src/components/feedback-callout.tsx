import { CheckCircledIcon, CrossCircledIcon } from "@radix-ui/react-icons";
import { Callout } from "@radix-ui/themes";

import { Button } from "@/components/theme-button";

/** 一次写动作的回执:成功一句绿的,失败一句红的(服务端回绝的原话)。 */
export type Feedback = { text: string; error: boolean };

/** 回执那一条 Callout。产品页、会话页与访问控制页同一份;`null` 即此刻没有回执,不画。 */
export function FeedbackCallout({ feedback }: { feedback: Feedback | null }) {
  if (feedback === null) return null;
  return (
    <Callout.Root
      role={feedback.error ? "alert" : "status"}
      color={feedback.error ? "red" : "green"}
      size="1"
    >
      <Callout.Icon>
        {feedback.error ? <CrossCircledIcon aria-hidden /> : <CheckCircledIcon aria-hidden />}
      </Callout.Icon>
      <Callout.Text>{feedback.text}</Callout.Text>
    </Callout.Root>
  );
}

/** 一页的主体没读出来:服务端的原话加一颗「重试」,不逼人刷新整页。 */
export function LoadError({ error, retrying, onRetry }: { error: Error; retrying: boolean; onRetry: () => void }) {
  return (
    <Callout.Root role="alert" color="red" size="1">
      <Callout.Icon><CrossCircledIcon aria-hidden /></Callout.Icon>
      <Callout.Text>{error.message}</Callout.Text>
      <Button
        variant="outline"
        color="gray"
        size={{ initial: "3", sm: "1" }}
        className="w-fit"
        disabled={retrying}
        onClick={onRetry}
      >
        {retrying ? "正在重试…" : "重试"}
      </Button>
    </Callout.Root>
  );
}
