import { z } from "zod";
import type { ImageProviderId } from "./types.js";

const provider = z.enum(["pinterest", "ddgs", "duitang"]);
export type ConversationalImageProvider = z.infer<typeof provider>;
export function isConversationalImageProvider(id: unknown): id is ConversationalImageProvider {
  return provider.safeParse(id).success;
}

const decisionSchema = z.strictObject({
  intent: z.enum(["image_search", "source_control", "ordinary"]),
  retrieval: z.enum(["ordinary", "specific_occurrence", "uncertain"]),
  action: z.enum(["none", "select", "exclude", "restore_default", "reuse_previous"]),
  provider: provider.nullable(),
  excluded: z.array(provider).max(3),
  scope: z.enum(["request", "image_topic", "persistent"]),
  strict: z.boolean(),
  reference: z.enum(["previous_selection", "last_confirmed_delivery"]).nullable(),
  sourceClause: z.string().max(200).nullable(),
});
export const IMAGE_PROVIDER_DECISION_SCHEMA = z.toJSONSchema(decisionSchema);
export type ImageProviderDecision = z.infer<typeof decisionSchema>;

const providerNames = /pinterest|\bddgs\b|duckduckgo|堆糖|p[站社]/iu;
const sourceReference = /(?:图片|搜图|找图|搜索)(?:的)?(?:图源|来源|源)|图源|搜索源/u;

export function mightControlImageProvider(text: string, hasImageTopic: boolean): boolean {
  return (providerNames.test(text) && /换|用|去|搜|找|默认|别|不要|switch|search|use|default|instead/iu.test(text)) ||
    (sourceReference.test(text) && /换|用|恢复|默认|之前|刚才|指定/u.test(text)) ||
    (hasImageTopic && /^恢复默认[。！!\s]*$/u.test(text));
}

// Validate a model-identified source-only excerpt before stripping it from a query
// or allowing a durable preference change. The model cannot propose new subject text.
export function parseImageProviderDecision(output: string, inbound: string): ImageProviderDecision | undefined {
  if (output.length > 2000) return;
  let json: unknown;
  try { json = JSON.parse(output); } catch { return; }
  const result = decisionSchema.safeParse(json);
  if (!result.success) return;
  const decision = result.data;
  if (decision.intent === "ordinary" || decision.action === "none") {
    return decision.action === "none" && !decision.sourceClause && !decision.provider && !decision.excluded.length &&
      (decision.intent !== "ordinary" || decision.retrieval !== "specific_occurrence") ? decision : undefined;
  }
  const clause = decision.sourceClause;
  if (!clause || inbound.indexOf(clause) < 0 || inbound.indexOf(clause) !== inbound.lastIndexOf(clause)) return;
  const remainder = clause.replace(/pinterest|\bddgs\b|duckduckgo|堆糖|p[站社]|搜索来源|搜索源|图源|搜索|这些图|这张图|这张|以后|从今以后|今后|长期|永久|接下来|这次|本次|刚才|之前|那个|默认|恢复|试试|换回|换成|换|改成|改用|不用|别用|不要|还是|再|搜图|找图|搜搜|搜|找|用|去|从|只|一直|都|了|吧|请|帮我|一下|switch|search|only|use|default|restore|never|instead|back|from|on|to|with|of|the|please|this time|sources?|providers?|[\s，。！？,.!?:：；;]+/giu, "");
  if (remainder || !/换|用|去|搜|找|默认|恢复|不要|switch|search|use|default|restore/iu.test(clause)) return;
  const mentioned = new Set<ConversationalImageProvider>();
  if (/pinterest|p[站社]/iu.test(clause)) mentioned.add("pinterest");
  if (/\bddgs\b|duckduckgo/iu.test(clause)) mentioned.add("ddgs");
  if (/堆糖/u.test(clause)) mentioned.add("duitang");
  if (decision.excluded.some((id) => !mentioned.has(id)) || (decision.provider && !mentioned.has(decision.provider))) return;
  if (decision.scope === "persistent" && !/以后|今后|长期|永久|默认|always|never|default/iu.test(clause)) return;
  if (decision.scope !== "request" && /这次|本次|这张|this time/iu.test(clause)) return;
  if (decision.action === "select" && (!decision.provider || decision.excluded.includes(decision.provider))) return;
  if (decision.action === "exclude" && (!decision.excluded.length || decision.provider)) return;
  if (decision.action === "restore_default" && (!/恢复默认|restore.*default/iu.test(clause) || decision.provider || decision.excluded.length)) return;
  if (decision.action === "reuse_previous" && (!decision.reference || !/刚才|之前|换回|back/iu.test(clause))) return;
  return decision;
}

export interface ImageProviderPreference {
  provider?: ConversationalImageProvider;
  strict?: boolean;
  excluded?: ConversationalImageProvider[];
}

export interface ImageProviderRoute {
  provider?: ImageProviderId;
  fallbackToDdgs?: boolean;
}

export function selectImageProvider(opts: {
  hasProvider: (id: ImageProviderId) => boolean;
  legacyDefault?: ImageProviderId;
  explicit?: ImageProviderPreference;
  topic?: ImageProviderPreference;
  persistent?: ImageProviderPreference;
  factual?: boolean;
}): ImageProviderRoute | undefined {
  const { hasProvider, explicit, topic, persistent } = opts;
  const current = explicit?.provider;
  const topicProvider = topic?.provider;
  const excluded = new Set([...(persistent?.excluded ?? []), ...(topic?.excluded ?? []), ...(explicit?.excluded ?? [])]);
  // An explicit selection can supersede lower-scope exclusions.
  if (current) return { provider: current };
  if (topicProvider && !explicit?.excluded?.includes(topicProvider)) return { provider: topicProvider };
  const permits = (id: ImageProviderId) => !excluded.has(id as ConversationalImageProvider) && hasProvider(id);
  if (persistent?.strict && persistent.provider && !excluded.has(persistent.provider)) return { provider: persistent.provider };
  if (opts.factual && permits("ddgs")) return { provider: "ddgs" };
  const automatic = (id: ImageProviderId): ImageProviderRoute => ({ provider: id, fallbackToDdgs: id === "pinterest" && permits("ddgs") });
  if (persistent?.provider && permits(persistent.provider)) return automatic(persistent.provider);
  if (permits("pinterest")) return automatic("pinterest");
  if (opts.legacyDefault && permits(opts.legacyDefault)) return excluded.size ? automatic(opts.legacyDefault) : {};
  if (excluded.size && permits("ddgs")) return { provider: "ddgs" };
  if (excluded.size && permits("duitang")) return { provider: "duitang" };
  return excluded.size || opts.factual ? undefined : {};
}
