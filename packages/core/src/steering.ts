import type { SteeringSignal } from "@rsion/uhal";

const ABORT_RETRY_EN_RE =
  /\b(?:abort|cancel\s+that|stop\s+it|never\s*mind|forget\s+it|start\s+over|scratch\s+that)\b/i;
const ABORT_RETRY_ZH_RE = /(?:算了|取消|停止|重新开始|别做了|放弃)/;

const EXPLICIT_CORRECTION_EN_RE =
  /\b(?:no,\s*don'?t|don'?t\s+do\s+that|stop\s+doing|not\s+what\s+i\s+asked|correction|always\s+remember|from\s+now\s+on|permanent\s+(?:project\s+)?preference|project\s+preferences?)\b/i;
const EXPLICIT_CORRECTION_ZH_RE =
  /(?:别这样|不要这样|纠正|记住规范|以后每次|永久偏好|团队规范)/;

const REACTIVE_CORRECTION_EN_RE =
  /\b(?:wrong|incorrect|revert|undo|that\s+broke|still\s+failing|still\s+broken|try\s+again|didn'?t\s+work|doesn'?t\s+work|failed\s+again)\b/i;
const REACTIVE_CORRECTION_ZH_RE =
  /(?:不对|错了|重来|撤回|回滚|还是[^\s，。！？]{0,8}报错|不行|没修好|搞错了|不是这个)/;

const ACCEPTANCE_EN_RE =
  /\b(?:thanks|thank\s+you|looks\s+good|perfect|lgtm|works\s+now|great(?:\s+job)?|awesome|nice\s+work|that\s+worked|fixed\s+now|ship\s+it)\b/i;
const ACCEPTANCE_ZH_RE = /(?:可以了|没问题|好了|谢谢|通过了|搞定了|不错|很好|生效了|修复了)/;

export interface SteeringClassifyOptions {
  readonly isInitialTurn?: boolean;
}

/** Ultra-fast (<0.1ms) local deterministic steering signal classifier for Fast Path intent routing. */
export function classifyFastPathSteering(
  text: string,
  opts?: SteeringClassifyOptions
): SteeringSignal {
  const trimmed = text.trim();
  if (!trimmed) return "neutral";
  if (ABORT_RETRY_EN_RE.test(trimmed) || ABORT_RETRY_ZH_RE.test(trimmed)) {
    return "abort_retry";
  }
  if (EXPLICIT_CORRECTION_EN_RE.test(trimmed) || EXPLICIT_CORRECTION_ZH_RE.test(trimmed)) {
    return "correction";
  }
  // Long turn-1 task descriptions/bug reports frequently mention "wrong" or "doesn't work"
  // while describing the issue under test; only treat reactive error words as user steering
  // on follow-up turns or short direct user replies.
  const suppressReactiveOnLongTurn1 = Boolean(opts?.isInitialTurn && trimmed.length > 280);
  if (
    !suppressReactiveOnLongTurn1 &&
    (REACTIVE_CORRECTION_EN_RE.test(trimmed) || REACTIVE_CORRECTION_ZH_RE.test(trimmed))
  ) {
    return "correction";
  }
  if (ACCEPTANCE_EN_RE.test(trimmed) || ACCEPTANCE_ZH_RE.test(trimmed)) {
    return "acceptance";
  }
  return "neutral";
}
