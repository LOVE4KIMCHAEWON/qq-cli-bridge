import { sanitizeForQq } from "../util/output-filter.js";

export const QQ_REPLY_SCHEMA = {
  type: "object",
  properties: {
    messages: {
      type: "array",
      description: "Write one complete conversational reply by default. Use two only when a separate second chat bubble feels natural. Keep paragraphs, lists, and equations inside their message.",
      items: { type: "string" },
      minItems: 1,
      maxItems: 2,
    },
  },
  required: ["messages"],
  additionalProperties: false,
};

export function parseQqReplyMessages(text: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Object.keys(value).length !== 1 || !("messages" in value)) return;
    if (!Array.isArray(value.messages) || value.messages.length < 1 || value.messages.length > 2) return;
    if (!value.messages.every((part: unknown) => typeof part === "string" && part.trim())) return;
    const messages = value.messages.map((part: string) => sanitizeForQq(part, 3500, true));
    return messages.every(Boolean) ? messages : undefined;
  } catch {
    return undefined;
  }
}

export function looksLikeQqReplyEnvelope(text: string): boolean {
  return /^\s*(?:```json\b|\{|\[\s*\{)/i.test(text);
}
