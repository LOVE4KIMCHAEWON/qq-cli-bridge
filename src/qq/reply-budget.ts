import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import type { PipelineTrace } from "../bridge/pipeline-trace.js";

export function qqReplyTimeLeft(target: ReplyTarget, trace: PipelineTrace): number {
  const inboundAt = Date.parse(trace.rawTimestamp ?? "");
  const start = Number.isFinite(inboundAt) ? Math.min(inboundAt, trace.startedAt) : trace.startedAt;
  return start + (target.scope === "group" ? 5 : 60) * 60_000 - Date.now();
}

export function hasQqReplyBudget(target: ReplyTarget, trace: PipelineTrace): boolean {
  // A real inbound event must stay passive. Explicit sends without an inbound
  // event keep their existing behavior.
  return (!trace.rawEventType || !!target.msgId) && trace.passiveReplyAttempts < 5 && qqReplyTimeLeft(target, trace) > 0;
}

export function reserveQqReply(target: ReplyTarget, trace?: PipelineTrace): boolean {
  if (!trace) return true;
  if (!hasQqReplyBudget(target, trace)) return false;
  trace.passiveReplyAttempts += 1;
  return true;
}
