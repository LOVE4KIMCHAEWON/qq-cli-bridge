import fs from "node:fs";
import type { AgentAdapter, AgentKind, AppConfig, RuntimeStatus } from "../types.js";
import { createAdapter } from "../adapters/registry.js";
import { getConfigWithSecrets, loadConfig, saveConfig } from "../config/store.js";
import { QqTransport } from "../qq/transport.js";
import { globalTurnLock } from "./turn-lock.js";
import { PipelineTrace, TurnReplyGate } from "./pipeline-trace.js";
import { LatencyTrace } from "./latency-trace.js";
import { ensureDataDirs, statePath } from "../paths.js";
import { log } from "../util/logger.js";
import { sanitizeForQq } from "../util/output-filter.js";
import {
  approvalHelpText,
  looksDangerous,
  parseApprovalMessage,
} from "../security/approval.js";
import { routeSlashCommand } from "../commands/router.js";
import { parseSlashCommand } from "../commands/parse.js";
import { normalizeInboundQqText } from "../qq/mentions.js";
import { hasQqReplyBudget, qqReplyTimeLeft } from "../qq/reply-budget.js";
import { getConversationModel } from "../models/conversation-store.js";
import {
  formatBridgeActionsTurnNote,
  formatQqQuotedTextNote,
  latestImageTopicQuery,
  listBridgeActions,
  recordBridgeAction,
  shouldInjectBridgeActionsTurnNote,
  stripModelPromptMetadata,
  type BridgeDeliveredImage,
} from "./recent-actions.js";
import {
  classifyImageFeedback,
  imageFeedbackPrompt,
  isImageBlacklistRequest,
  resolveImageReference,
  type ImageReference,
  type ImageReferenceBoundary,
} from "./image-reference.js";
import {
  isConversationalImageProvider, mightControlImageProvider, parseImageProviderDecision, selectImageProvider,
  type ImageProviderDecision, type ImageProviderPreference, type ImageProviderRoute,
} from "../media/provider-routing.js";
import { getImageProviderPreference, setImageProviderPreference } from "../media/provider-preferences.js";
import {
  formatGroupSpeakerPrefix,
  formatGroupTurnContextNote,
} from "./group-context.js";
import {
  buildTurnUsageRecord,
  recordTurnUsage,
} from "../telemetry/usage.js";
import {
  backendCanInspectImages,
  configureImageMediaService,
  containsTechnicalAttributionText,
  emptyAgentTurnUserText,
  extractInboundImages,
  formatMinimalVisibleCredit,
  getImageMediaService,
  getImageSession,
  clearImageProviderOverride,
  imagePresenceNoteForModel,
  imageReceivedAckText,
  imageSessionKey,
  isEmptyAgentTurnStub,
  looksLikeVisionIdentityAsk,
  parseImageIntent,
  parseImageSlashArgs,
  rememberImageDelivered,
  rememberSentImage,
  resolveLastImageQuery,
  resolvePendingImageCount,
  resolvePendingImageQuery,
  setPendingImageRequest,
  setImageProviderTopic,
  visionIdentityUnsupportedText,
  withConversationImageLock,
  type QqInboundAttachmentLike,
} from "../media/index.js";
import type { ImageIntent, ImageIntentContext } from "../media/intent.js";
import type { ImageProviderId } from "../media/types.js";
import { blacklistImage, hashImageBytes, isImageBlacklisted } from "../media/image-blacklist.js";
import type { ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { randomUUID } from "node:crypto";

interface PendingApproval {
  message: string;
  replyTarget: ReplyTarget;
  sessionId: string;
}

const MENTION_COOLDOWN_MS = 8_000;
const ASIDE_TIMEOUT_MS = 4_000;
const MENTION_ACK = "我在，想聊什么？";
const CAPTURE_TIME_NOTE = "来源描述提到你指定的地点或活动，拍摄时间未核实。";
const NO_OTHER_IMAGE = "这次没找到其他合适的图片。";

interface ImageCommentaryContext {
  originalRequest: string;
  previousSubject?: string;
  isCurrent: () => boolean;
}

export class BridgeRuntime {
  private config: AppConfig;
  private transport?: QqTransport;
  private adapter?: AgentAdapter;
  private pendingApproval?: PendingApproval;
  private lastReplyTarget?: ReplyTarget;
  private stopping = false;
  private ensureQqLock?: Promise<QqTransport>;
  private persistTimer?: NodeJS.Timeout;
  private readonly lastBareMention = new Map<string, number>();
  private readonly latestInbound = new Map<string, string>();
  private readonly imageReferenceBoundaries = new Map<string, ImageReferenceBoundary>();
  private pendingPersist?: {
    agent: AgentKind;
    sessionId: string | undefined;
    cwd: string;
    customName?: string;
  };

  constructor() {
    this.config = getConfigWithSecrets({ force: true });
  }

  reloadConfig(force = false): void {
    this.config = getConfigWithSecrets({ force });
  }

  getStatus(): RuntimeStatus {
    return {
      qqConnected: this.transport?.isConnected() ?? false,
      activeAgent: this.adapter?.kind,
      sessionId: this.adapter?.getSessionId() ?? this.config.active?.sessionId,
      cwd: this.config.active?.cwd,
      bridgeMode: this.config.bridge.mode,
      busy: globalTurnLock.isBusy(),
      allowlistCount: this.config.allowlist.users.length,
    };
  }

  async ensureQq(): Promise<QqTransport> {
    this.reloadConfig(true);
    if (!this.config.qq) {
      throw new Error("QQ is not configured. Run: qqbridge setup");
    }
    if (this.transport) return this.transport;
    if (this.ensureQqLock) return this.ensureQqLock;

    this.ensureQqLock = (async () => {
      if (this.transport) return this.transport;
      const transport = new QqTransport(this.config.qq!, this.config);
      transport.setMessageHandler(async (msg) => {
        await this.handleQqMessage(
          msg.text,
          msg.replyTarget,
          msg.senderId,
          msg.trace,
          msg.conversationId,
          msg.attachments,
          msg.mentionOnly,
          msg.replyRefs,
          msg.quotedText,
        );
      });
      await transport.start();
      this.transport = transport;
      return transport;
    })();

    try {
      return await this.ensureQqLock;
    } finally {
      this.ensureQqLock = undefined;
    }
  }

  async switchAgent(
    kind: AgentKind,
    options: { cwd?: string; customName?: string; attachTerminal?: boolean } = {},
  ): Promise<void> {
    await this.ensureQq();

    const {
      ensureChatRuntimeDir,
      prepareChatOnlyStartup,
      chatOnlyStatusLine,
      isQqChatBackendAllowed,
      qqChatBackendBlockReason,
    } = await import("../security/chat-only.js");

    if (!isQqChatBackendAllowed(kind)) {
      throw new Error(qqChatBackendBlockReason(kind));
    }

    if (kind === "codex") {
      const transport = this.config.agents.codex.transport ?? "oneshot";
      if (transport !== "app-server") {
        throw new Error(
          "Codex QQ requires agents.codex.transport=app-server (restricted mode). " +
            "Run: qqbridge verify-codex-restricted && qqbridge codex --transport app-server --no-terminal",
        );
      }
      const { assertCodexRestrictedReadyForQq } = await import(
        "../security/codex-restricted.js"
      );
      assertCodexRestrictedReadyForQq();
    }

    const prepared = prepareChatOnlyStartup();
    const cwd = ensureChatRuntimeDir();
    console.log(`[qqbridge] ${prepared.note}`);

    if (this.adapter) {
      await this.adapter.stop();
      this.adapter = undefined;
    }

    this.reloadConfig(true);
    const { configureMemoryManager } = await import("../memory/manager.js");
    configureMemoryManager({ config: this.config.bridge.memory });
    console.log(
      `[qqbridge] Memory Manager ${this.config.bridge.memory?.enabled === false ? "disabled" : "enabled"} (data/memory/memory.sqlite)`,
    );
    const { configureCultureManager } = await import("../culture/manager.js");
    configureCultureManager({ config: this.config.bridge.culture });
    console.log(
      `[qqbridge] Culture KB ${this.config.bridge.culture?.enabled === false ? "disabled" : "enabled"} (data/culture/culture.sqlite)`,
    );
    configureImageMediaService(this.config.bridge.images);
    {
      const img = this.config.bridge.images;
      const priority = (img?.providerPriority?.length
        ? img.providerPriority
        : ["ddgs"]
      ).join("→");
      const fb = img?.autoFallback === true ? "+autoFallback" : "";
      console.log(
        `[qqbridge] Image search ${img?.enabled === false ? "disabled" : "enabled"} (${priority}${fb}; explicit --provider= still available; no AI generation)`,
      );
    }
    const adapter = createAdapter(kind, this.config, options.customName);
    const transportMode =
      kind === "agent" ? (this.config.agents.agent.transport ?? "oneshot") : undefined;
    if (transportMode) {
      console.log(`[qqbridge] Cursor transport: ${transportMode}`);
    }
    adapter.onOutput((output) => {
      if (output.sessionId) {
        this.persistActive(kind, output.sessionId, cwd, options.customName);
      }
      // status lines are logged once in adapter.emit with listenerCount
    });

    console.log(`[qqbridge] Starting ${adapter.displayName}…`);
    console.log(`[qqbridge] ${chatOnlyStatusLine(adapter.displayName)}`);
    await adapter.start({
      cwd,
      // Never resume a stored oneshot/privileged session id under chat-only.
      sessionId: undefined,
      bridgeMode: this.config.bridge.mode,
      interactive: false,
    });

    this.adapter = adapter;
    this.persistActive(kind, adapter.getSessionId(), cwd, options.customName);
    this.writeRuntimeState();

    console.log(`[qqbridge] Agent ready. session=${adapter.getSessionId() ?? "(none)"}`);
    console.log("[qqbridge] QQ remains connected. Send a private message to the bot.");
    console.log("[qqbridge] Chat-only mode: interactive terminal attach is disabled.");

    // Chat-only: never attach a full interactive agent terminal from QQ bridge.
    if (options.attachTerminal) {
      console.log(
        "[qqbridge] Ignoring --terminal: Chat-only policy keeps the agent headless.",
      );
    }
  }

  async handleQqMessage(
    text: string,
    replyTarget: ReplyTarget,
    senderId: string,
    trace: PipelineTrace = new PipelineTrace(),
    conversationId?: string,
    attachments: QqInboundAttachmentLike[] = [],
    mentionOnly = false,
    replyRefs?: readonly string[],
    quotedText?: string,
  ): Promise<void> {
    this.lastReplyTarget = replyTarget;
    // Use cached config for hot path; force-refresh only when allowlist empty (setup race).
    this.reloadConfig(false);
    const convId =
      conversationId ?? `${replyTarget.scope}:${replyTarget.targetId}`;
    const latency = new LatencyTrace("qq_message");
    latency.mark("qq_inbound");
    (trace as PipelineTrace & { latency?: LatencyTrace }).latency = latency;

    // C2C-only empty-allowlist guard — must not block group @mentions.
    const { shouldBlockForEmptyC2cAllowlist } = await import("../qq/access.js");
    if (shouldBlockForEmptyC2cAllowlist(this.config, replyTarget.scope)) {
      await this.transport?.sendText(
        replyTarget,
        `Access denied. Your openid is not allowlisted.\nAsk the operator to run:\n  qqbridge allowlist add ${senderId}`,
        trace,
      );
      return;
    }

    // Strip QQ <@openid> markers before slash routing / agent turns (group @bot /cmd).
    const inbound = normalizeInboundQqText(text);
    const images = extractInboundImages(attachments);
    // A new topic by a group member must not invalidate another member's context.
    const imgSession = imageSessionKey(convId, senderId);
    const blacklistRequest = attachments.length === 0 && isImageBlacklistRequest(inbound);
    const feedback = attachments.length === 0 ? classifyImageFeedback(inbound) : undefined;
    const boundary = this.imageReferenceBoundaries.get(imgSession);
    // Bare corrections only resolve to an image through a verified QQ quote.
    // Contextual corrections may also refer to the sender's current image exchange.
    const resolveReference = blacklistRequest || (feedback !== undefined && (
      !!replyRefs?.length || feedback === "explicit" || (feedback === "contextual" && !!boundary?.requestId)
    ));
    const reference = resolveReference
      ? resolveImageReference({
          actions: listBridgeActions(convId), conversationId: convId, senderId, replyRefs,
          boundary, now: Date.now(), requireUniqueRecent: blacklistRequest,
        })
      : undefined;
    const imageFeedback = blacklistRequest || reference !== undefined || (feedback === "explicit" && !quotedText);
    if (!imageFeedback && (inbound || images.length || mentionOnly)) {
      this.setImageReferenceBoundary(imgSession, {});
    }
    // Only real, accepted conversation activity invalidates a pending image aside.
    if (inbound || images.length || mentionOnly) {
      this.latestInbound.delete(convId);
      this.latestInbound.set(convId, trace.handlerId);
      if (this.latestInbound.size > 512) this.latestInbound.delete(this.latestInbound.keys().next().value!);
    }
    if (mentionOnly && replyTarget.scope === "group" && !inbound && attachments.length === 0) {
      await this.handleBareMention(replyTarget, convId, trace);
      return;
    }
    if (imageFeedback) {
      await this.replyToImageFeedback(inbound, replyTarget, convId, senderId, imgSession, trace, reference, blacklistRequest);
      return;
    }
    const commentaryContext = (): ImageCommentaryContext => ({
      originalRequest: inbound,
      previousSubject: resolveLastImageQuery(imgSession),
      isCurrent: () => this.latestInbound.get(convId) === trace.handlerId,
    });

    // Inbound images: no verified multimodal backend → honest ack, never invent vision.
    if (images.length > 0 && !backendCanInspectImages(this.adapter?.kind)) {
      if (!inbound) {
        await this.transport?.sendText(
          replyTarget,
          imageReceivedAckText(images.length),
          trace,
        );
        return;
      }
      // Vision-identity asks with attachments: do not invent faces from prior chat.
      if (looksLikeVisionIdentityAsk(inbound)) {
        await this.transport?.sendText(
          replyTarget,
          visionIdentityUnsupportedText(),
          trace,
        );
        return;
      }
      // Text + image: continue with text only and a clear non-vision note for the model.
    }

    // Explicit /image <query> (Bridge-owned; never forwarded to Claude/Codex tools).
    // Optional: /image --provider=ddgs <query> or /image @searxng <query>
    const slashParsed = parseSlashCommand(inbound);
    if (slashParsed?.name === "image" || slashParsed?.name === "img") {
      const parsedImg = parseImageSlashArgs(slashParsed.args);
      if (!parsedImg.query) {
        await this.transport?.sendText(
          replyTarget,
          "Usage: /image <query>  — e.g. /image cat  or  /image --provider=ddgs Minji",
          trace,
        );
        return;
      }
      const previousSubject = resolveLastImageQuery(
        imgSession,
        latestImageTopicQuery(convId, senderId),
      );
      const preferDifferent = !!previousSubject;
      log.info("media:intent", {
        kind: "search",
        via: "slash",
        queryLen: parsedImg.query.length,
        preferDifferent,
        provider: parsedImg.provider ?? null,
        scope: replyTarget.scope,
      });
      await this.handleImageSearchRequest(
        parsedImg.query,
        replyTarget,
        convId,
        trace,
        {
          preferDifferent,
          provider: parsedImg.provider as ImageProviderId | undefined,
          sessionKey: imgSession,
          requesterId: senderId,
          commentary: commentaryContext(),
        },
      );
      return;
    }

    // Slash commands are local — no LLM, no agent required for /help.
    // Dedup already happened in transport; handle exactly once here.
    const slash = await routeSlashCommand(inbound, {
      adapter: this.adapter,
      conversationId: convId,
      senderId,
    });
    if (slash.handled) {
      if (slash.reply) {
        await this.transport?.sendText(replyTarget, slash.reply, trace);
      }
      return;
    }

    // Natural-language image search / generation refusal (Bridge layer).
    // Must run before any LLM turn so Codex cannot invent "图片正在路上".
    // Resolve “她/这张/换一批/继续…” from IMAGE_SENT + Bridge image-session state.
    const pendingImageQuery = resolvePendingImageQuery(imgSession);
    const previousImageSubject = pendingImageQuery ||
      resolveLastImageQuery(imgSession, latestImageTopicQuery(convId, senderId));
    const imageContext = {
      lastImageQuery: previousImageSubject,
      pendingImageQuery,
      pendingCount: resolvePendingImageCount(imgSession),
    };
    let imageIntent = parseImageIntent(inbound, imageContext);
    if (imageIntent.kind === "generate_refused") {
      log.info("media:intent", {
        kind: "generate_refused",
        queryLen: imageIntent.query?.length ?? 0,
        scope: replyTarget.scope,
      });
      await this.transport?.sendText(
        replyTarget,
        "我不会用 AI 生成图片。直接说「来张…」「有没有…图」之类的就行，我去公开图库里找现成的。",
        trace,
      );
      return;
    }
    let providerRoute: ImageProviderRoute | undefined;
    if (!images.length && (imageIntent.kind === "search" || mightControlImageProvider(inbound, !!previousImageSubject))) {
      const routing = await this.routeNaturalImageRequest(inbound, imageIntent, imageContext, imgSession, senderId, convId, replyTarget, trace);
      if (routing === undefined) return;
      imageIntent = routing.intent;
      providerRoute = routing.route;
    }
    if (imageIntent.kind === "search") {
      log.info("media:intent", {
        kind: "search",
        queryLen: imageIntent.query.length,
        preferDifferent: !!imageIntent.preferDifferent,
        count: imageIntent.count ?? 1,
        via: "nl",
        scope: replyTarget.scope,
      });
      await this.handleImageSearchRequest(
        imageIntent.query,
        replyTarget,
        convId,
        trace,
        {
          preferDifferent: imageIntent.preferDifferent,
          count: imageIntent.count,
          provider: providerRoute?.provider,
          fallbackToDdgs: providerRoute?.fallbackToDdgs,
          sessionKey: imgSession,
          requesterId: senderId,
          commentary: commentaryContext(),
        },
      );
      return;
    }

    if (!this.adapter) {
      await this.transport?.sendText(
        replyTarget,
        "No active agent. On the PC run: qqbridge gemini|codex|claude|agent",
        trace,
      );
      return;
    }

    const decision = parseApprovalMessage(inbound);
    if (this.pendingApproval) {
      if (decision === "approve_once") {
        const pending = this.pendingApproval;
        this.pendingApproval = undefined;
        await this.runAgentTurn(
          pending.message,
          pending.replyTarget,
          pending.sessionId,
          trace,
          convId,
        );
        return;
      }
      if (decision === "deny") {
        this.pendingApproval = undefined;
        await this.transport?.sendText(
          replyTarget,
          "Denied. The pending action was not sent to the agent.",
          trace,
        );
        return;
      }
      await this.transport?.sendText(replyTarget, approvalHelpText(), trace);
      return;
    }

    if (decision !== "not_approval") {
      await this.transport?.sendText(
        replyTarget,
        "No pending dangerous action. Your message was not treated as an approval.",
        trace,
      );
      return;
    }

    if (this.config.bridge.requireApprovalForDangerous && looksDangerous(inbound)) {
      this.pendingApproval = {
        message: inbound,
        replyTarget,
        sessionId: this.adapter.getSessionId() ?? "",
      };
      await this.transport?.sendText(replyTarget, approvalHelpText(), trace);
      return;
    }

    let agentText =
      images.length > 0 && !backendCanInspectImages(this.adapter.kind)
        ? `${imagePresenceNoteForModel(images.length)}\n${inbound}`
        : inbound;

    // Shared group Codex thread: label speaker + topic override without splitting threads.
    if (replyTarget.scope === "group") {
      const speaker = formatGroupSpeakerPrefix(senderId);
      const groupNote = formatGroupTurnContextNote({
        senderId,
        userText: inbound,
      });
      agentText = `${groupNote}\n\n${speaker} ${agentText}`;
    }

    await this.runAgentTurn(
      agentText,
      replyTarget,
      this.adapter.getSessionId() ?? "",
      trace,
      convId,
      quotedText,
    );
  }

  private async routeNaturalImageRequest(
    inbound: string, intent: ImageIntent, context: ImageIntentContext, sessionKey: string, senderId: string,
    conversationId: string, target: ReplyTarget, trace: PipelineTrace,
  ): Promise<{ intent: ImageIntent; route?: ImageProviderRoute } | undefined> {
    const service = getImageMediaService();
    if (!service.enabled || !service.hasProvider) return { intent };
    const session = getImageSession(sessionKey);
    const previous = context.lastImageQuery;
    const topic = session.providerTopic?.query === previous ? session.providerTopic : undefined;
    const scoped = !!senderId && senderId !== "unknown";
    const providerControl = mightControlImageProvider(inbound, !!previous);
    const isRelated = (query: string, text: string) => !!previous &&
      (query === previous || parseImageIntent(text).kind !== "search");
    if (intent.kind === "search" && !providerControl && session.pendingProviderRoute &&
      intent.query === context.pendingImageQuery && parseImageIntent(inbound, { lastImageQuery: previous }).kind !== "search") {
      return { intent, route: session.pendingProviderRoute };
    }
    let decision: ImageProviderDecision | undefined;
    if (providerControl || ((service.pinterestRoutingEnabled || service.hasProvider("pinterest")) &&
      intent.kind === "search" && topic?.query !== intent.query)) {
      const boundary = this.imageReferenceBoundaries.get(sessionKey);
      decision = await this.collectImageProviderDecision(inbound, intent, previous, target, conversationId, trace);
      if (this.imageReferenceBoundaries.get(sessionKey) !== boundary || !hasQqReplyBudget(target, trace)) return;
    }

    let queryText = inbound;
    let explicit: ImageProviderPreference | undefined;
    let updatedOverride: ImageProviderPreference | undefined;
    let persistent: ImageProviderPreference | undefined;
    const reply = (text: string) => this.transport?.sendText(target, text, trace);
    try {
      if (scoped) persistent = getImageProviderPreference(sessionKey);
      if (decision && decision.action !== "none" && decision.sourceClause) {
        queryText = inbound.replace(decision.sourceClause, " ").replace(/^[\s，。！？、,.!?；;]+|[\s，。！？、,.!?；;]+$/gu, "");
        const parsed = parseImageIntent(queryText, context);
        const sourceOnly = !queryText || /^(?:这张(?:图|照片)?|这些图|那张(?:图|照片)?)$/u.test(queryText);
        // Reported speech or other text surrounding a supposed directive must
        // not become a source switch or write a user preference.
        if (!sourceOnly && parsed.kind !== "search") return { intent: { kind: "none" } };
        if (!scoped) { await reply("暂时无法确认你的搜图会话，请直接指定这次要找的图。"); return; }

        if (decision.action === "restore_default") {
          setImageProviderPreference(sessionKey);
          clearImageProviderOverride(sessionKey);
          await reply("已恢复默认搜图来源。");
          return;
        }
        let provider = decision.provider ?? undefined;
        if (decision.action === "reuse_previous") {
          const previousSource = decision.reference === "previous_selection" ? topic?.previousSelection :
            topic?.lastConfirmedProvider ?? listBridgeActions(conversationId)
              .find((entry) => entry.requesterId === senderId && entry.query === previous && entry.status === "sent" && entry.delivered)?.provider;
          if (!isConversationalImageProvider(previousSource)) { await reply("你想换回哪个搜图来源？"); return; }
          provider = previousSource;
        }
        if (provider && !service.hasProvider(provider)) { await reply(`图源 ${provider} 当前不可用。`); return; }
        explicit = { provider, excluded: decision.excluded };
        if (decision.scope === "persistent") {
          const chosen = provider ?? (persistent?.provider && !decision.excluded.includes(persistent.provider) ? persistent.provider : undefined);
          const excluded = [...new Set([...(persistent?.excluded ?? []), ...decision.excluded])].filter((id) => id !== chosen);
          const strict = provider ? decision.strict && /只|only/iu.test(decision.sourceClause) : persistent?.strict;
          persistent = { provider: chosen, strict, excluded };
          setImageProviderPreference(sessionKey, persistent);
          if (parsed.kind !== "search") { await reply(chosen ? `已将默认图源设为 ${chosen}。` : "已记住你排除的图源。"); return; }
        }
        if (decision.scope === "image_topic") {
          updatedOverride = explicit;
          if (parsed.kind !== "search" && decision.intent === "source_control") {
            if (!previous) { await reply("你想用这个图源找什么图？"); return; }
            setImageProviderTopic(sessionKey, { ...topic, query: previous, updatedAt: Date.now(), override: updatedOverride });
            await reply(provider ? `这组图接下来用 ${provider} 搜。` : "这组图接下来会避开你排除的图源。");
            return;
          }
        }
        if (parsed.kind === "search") intent = parsed;
        else if (previous) intent = { kind: "search", query: previous, preferDifferent: true };
        else { await reply("你想用这个图源找什么图？"); return; }
      }
    } catch (error) {
      log.warn("media:provider_preference_error", { errorType: (error as Error).name });
      if (decision?.action && decision.action !== "none") { await reply("这次没能更新图源，请稍后再试。"); return; }
    }
    if (intent.kind !== "search") return { intent };

    const related = isRelated(intent.query, queryText);
    const factual = decision?.retrieval === "specific_occurrence" || (related && topic?.factual === true);
    if (factual && /^(?:这|那)个(?:活动|事件|事故)(?:当时|的|现场|$)/u.test(intent.query)) {
      await reply("你指的是哪个活动或事件？告诉我名称或地点，我再找现场图。");
      return;
    }
    const override = updatedOverride ?? (related ? topic?.override : undefined);
    const route = selectImageProvider({
      hasProvider: (id) => service.hasProvider(id), legacyDefault: service.legacyDefaultProvider,
      explicit, topic: override, persistent, factual,
    });
    if (!route) { await reply("当前没有符合你要求的可用图源。"); return; }
    setImageProviderTopic(sessionKey, {
      ...(related ? topic : undefined), query: intent.query, updatedAt: Date.now(), factual, override,
    });
    return { intent, route };
  }

  private async collectImageProviderDecision(
    inbound: string, intent: ImageIntent, previous: string | undefined,
    target: ReplyTarget, conversationId: string, trace: PipelineTrace,
  ): Promise<ImageProviderDecision | undefined> {
    const adapter = this.adapter;
    const timeoutMs = Math.min(2_000, qqReplyTimeLeft(target, trace) - 500);
    if (this.stopping || adapter?.kind !== "codex" || !adapter.decideImageProvider || globalTurnLock.isBusy() || timeoutMs < 500) return;
    const prompt = "Classify image-source intent in this one QQ turn. A particular real-world event, requested capture time or evidence of a specific occurrence is specific_occurrence. A generic person, place, wallpaper, or inspiration is ordinary. " +
      "pinterest aliases in source context: P站, P社; duitang: 堆糖; ddgs: DDGS. Only classify a source action if directly instructed by the speaker, not mentioned or quoted. " +
      "sourceClause must be copied verbatim and contain only source-control wording. Keep search subject and quantity outside it. 这次 means request, 接下来/换源再找 means image_topic, 以后默认 means persistent. " +
      "Use image_search when asked to search now (including 换堆糖搜搜); source_control for setting a source without searching; ordinary for unrelated conversation. " +
      "Use strict for explicitly exclusive preferences. Resolve 换回 to previous_selection or the source of the image just sent to last_confirmed_delivery.\n" +
      JSON.stringify({ message: inbound.slice(0, 500), subject: intent.kind === "search" ? intent.query : null, previousSubject: previous ?? null });
    try {
      return await globalTurnLock.run(async () => {
        if (this.adapter !== adapter || this.stopping) return;
        const preference = getConversationModel(conversationId);
        const deadline = Date.now() + timeoutMs;
        trace.markSpawn();
        const json = await adapter.decideImageProvider!(prompt, {
          modelId: preference?.backend === "codex" ? preference.modelId : undefined, timeoutMs,
        });
        if (json && this.adapter === adapter && !this.stopping && Date.now() <= deadline) return parseImageProviderDecision(json, inbound);
      });
    } catch (error) {
      log.info("media:provider_decision_skipped", { errorType: (error as Error).name });
    }
  }

  private setImageReferenceBoundary(key: string, boundary: ImageReferenceBoundary): void {
    this.imageReferenceBoundaries.delete(key);
    this.imageReferenceBoundaries.set(key, boundary);
    if (this.imageReferenceBoundaries.size > 512) {
      this.imageReferenceBoundaries.delete(this.imageReferenceBoundaries.keys().next().value!);
    }
  }

  private async replyToImageFeedback(
    text: string,
    target: ReplyTarget,
    conversationId: string,
    senderId: string,
    sessionKey: string,
    trace: PipelineTrace,
    reference: ImageReference | undefined,
    blacklistRequest = false,
  ): Promise<void> {
    if (!hasQqReplyBudget(target, trace)) return;
    const boundary = this.imageReferenceBoundaries.get(sessionKey);
    let reply = "你指的是哪条消息？如果是图片，可以直接回复那张图。";
    if (blacklistRequest) {
      reply = "你想屏蔽哪张图？请直接回复那张图。";
      if (reference) {
        const { image } = reference;
        reply = "这张图的发送记录里没有可核对的图片指纹，暂时没法把它加入黑名单。";
        if (image.contentSha256) {
          try {
            const result = blacklistImage({
              contentSha256: image.contentSha256,
              blockedByUserId: senderId !== "unknown" ? senderId || undefined : undefined,
              sourceConversationId: conversationId,
              sampleCandidateId: image.imageId,
              sampleTitle: image.title,
            });
            reply = result === "added"
              ? "这张已加入黑名单，以后我在任何聊天里都会跳过它。"
              : "这张已经在黑名单里了，我会继续跳过它。";
          } catch (error) {
            log.warn("media:blacklist_write_failed", { handlerId: trace.handlerId, errorType: (error as Error).name });
            reply = "这次没能保存到黑名单，请稍后再试。";
          }
        }
      }
    } else if (reference) {
      // An isolated, tool-free Codex thread cannot pick up stale chat or Memory.
      // Only accept a bounded choice so the visible reply cannot invent facts.
      const response = await this.collectQqAside(imageFeedbackPrompt(text, reference), target, conversationId, trace);
      if (this.imageReferenceBoundaries.get(sessionKey) !== boundary || !hasQqReplyBudget(target, trace)) return;
      const detail = response === "请说明" ? "你介意说一下哪里不符吗？" : "";
      reply = `收到，你说的是「${reference.action.query}」那次发的图。我没法仅凭来源信息核实照片内容。${detail}`;
    }
    try {
      await this.transport?.sendText(target, reply, trace);
    } catch {
      // QQ may have delivered the reply despite the error. Never send a second one.
    }
  }

  private async handleBareMention(target: ReplyTarget, conversationId: string, trace: PipelineTrace): Promise<void> {
    const now = Date.now();
    for (const [key, until] of this.lastBareMention) {
      if (until <= now) this.lastBareMention.delete(key);
    }
    if (this.lastBareMention.has(conversationId)) return;
    this.lastBareMention.set(conversationId, now + MENTION_COOLDOWN_MS);
    const text = await this.collectQqAside(
      "有位群友只 @ 了你，没有附带文字。自然地回应一下，给对方留出继续说话的空间。不要猜测对方的问题。",
      target, conversationId, trace,
    );
    try {
      await this.transport?.sendText(target, text ?? MENTION_ACK, trace);
    } catch {
      // The transport logs the failure. A timed-out ACK may already be visible.
    }
  }

  private async collectQqAside(prompt: string, target: ReplyTarget, conversationId: string, trace: PipelineTrace): Promise<string | undefined> {
    const adapter = this.adapter;
    const remaining = qqReplyTimeLeft(target, trace);
    if (this.stopping || adapter?.kind !== "codex" || !adapter.sendQqAside || globalTurnLock.isBusy() ||
      !hasQqReplyBudget(target, trace) || remaining < 1_000) return;
    const timeoutMs = Math.min(ASIDE_TIMEOUT_MS, remaining - 500);
    try {
      return await globalTurnLock.run(async () => {
        if (this.stopping || this.adapter !== adapter) return;
        const pref = getConversationModel(conversationId);
        const deadline = Date.now() + timeoutMs;
        trace.markSpawn();
        const text = await adapter.sendQqAside!(prompt, {
          modelId: pref?.backend === "codex" ? pref.modelId : undefined,
          timeoutMs,
        });
        return this.adapter === adapter && !this.stopping && Date.now() <= deadline ? text : undefined;
      });
    } catch (err) {
      log.info("pipeline:qq_aside_failed", { handlerId: trace.handlerId, errorType: (err as Error).name });
      return undefined;
    }
  }

  /** Bridge-owned image search → SSRF-safe download → QQ sendImage(buffer). */
  private async handleImageSearchRequest(
    query: string,
    replyTarget: ReplyTarget,
    conversationId: string,
    trace: PipelineTrace,
    opts: {
      preferDifferent?: boolean;
      count?: number;
      provider?: ImageProviderId;
      fallbackToDdgs?: boolean;
      /** Per-requester image session key (group-safe). */
      sessionKey?: string;
      requesterId?: string;
      commentary?: ImageCommentaryContext;
    } = {},
  ): Promise<void> {
    this.setImageReferenceBoundary(opts.sessionKey ?? conversationId, { requestId: trace.handlerId });
    // Serialize image ops per QQ conversation so concurrent members cannot
    // snapshot the same recent-sent set or interleave batch deliveries.
    const sent = await withConversationImageLock(conversationId, () =>
      this.runImageSearchRequest(query, replyTarget, conversationId, trace, opts),
    );
    const context = opts.commentary;
    if (!sent || !context?.isCurrent()) return;
    // Only add commentary when there is a preference or topic to respond to.
    // A bare request or “再来一张” gets the image alone.
    if (!/想看|喜欢|适合|清晰|机场|舞台|合照|壁纸|可爱|不太|不要|不好看|不是|顺便|点评|聊聊|说说|推荐/u.test(context.originalRequest)) return;
    const prompt = "图片已由桥接程序成功发送。根据以下上下文写一句有帮助的自然中文短评；可以留空。" +
      "只回应用户的偏好或话题，不描述图像内容，不声称看过、搜索过或发送过图片。\n" +
      JSON.stringify({
        request: context.originalRequest.slice(0, 300),
        subject: query.slice(0, 120),
        replacement: !!opts.preferDifferent,
        confirmedDelivery: true,
        previousSubject: context.previousSubject?.slice(0, 120),
      });
    const text = await this.collectQqAside(prompt, replyTarget, conversationId, trace);
    if (!text || !context.isCurrent() || !hasQqReplyBudget(replyTarget, trace)) return;
    // Delivery facts come from the bridge. Withhold commentary that asserts
    // visual inspection or reports a send, rather than forwarding it as fact.
    if (/(?:发(?:送|出|了|给)|传(?:了|到|给)|已发|看(?:见|到|过)|看了|图[里中上]|照片[里中上]|画面|背景|搜(?:到|了)|找到了|\b(?:sent|delivered|uploaded|I (?:see|saw|found)|the (?:image|photo) shows)\b)/i.test(text)) return;
    try {
      await this.transport?.sendText(replyTarget, text, trace);
    } catch {
      log.info("media:commentary_send_failed", { handlerId: trace.handlerId });
    }
  }

  private async runImageSearchRequest(
    query: string,
    replyTarget: ReplyTarget,
    conversationId: string,
    trace: PipelineTrace,
    opts: {
      preferDifferent?: boolean;
      count?: number;
      provider?: ImageProviderId;
      fallbackToDdgs?: boolean;
      sessionKey?: string;
      requesterId?: string;
      commentary?: ImageCommentaryContext;
    } = {},
  ): Promise<boolean> {
    const service = getImageMediaService();
    if (!hasQqReplyBudget(replyTarget, trace)) return false;
    const sessionKey = opts.sessionKey ?? conversationId;
    const requested = Math.max(1, opts.count ?? 1);
    if (!service.enabled) {
      recordBridgeAction({
        kind: "image_search_send",
        status: "disabled",
        conversationId,
        requesterId: opts.requesterId,
        query,
        requestId: trace.handlerId,
        error: "images disabled",
        requestedCount: requested,
        confirmedSentCount: 0,
      });
      await this.transport?.sendText(replyTarget, "图片搜索未启用。", trace);
      return false;
    }
    // Mark pending so nudges like「发啊」can retry if delivery fails mid-flight.
    const oldTopic = getImageSession(sessionKey).providerTopic;
    const topic = oldTopic?.query === query ? oldTopic : undefined;
    const selection = opts.provider ?? (service.hasProvider?.("pinterest") ? "pinterest" : service.legacyDefaultProvider);
    setImageProviderTopic(sessionKey, {
      ...topic, query, updatedAt: Date.now(), currentSelection: selection,
      previousSelection: selection && topic?.currentSelection && selection !== topic.currentSelection ? topic.currentSelection : topic?.previousSelection,
    });
    setPendingImageRequest(sessionKey, query, {
      preferDifferent: opts.preferDifferent,
      count: requested,
      providerRoute: opts.provider ? { provider: opts.provider, fallbackToDdgs: opts.fallbackToDdgs } : undefined,
    });
    const context = { sessionKey, requestId: trace.handlerId, deadline: Date.now() + qqReplyTimeLeft(replyTarget, trace) };
    const outcomes =
      requested > 1
        ? await service.findAndDownloadMany(query, conversationId, {
            preferDifferent: opts.preferDifferent,
            count: requested,
            provider: opts.provider,
            fallbackToDdgs: opts.fallbackToDdgs,
            context,
          })
        : [
            await service.findAndDownload(query, conversationId, {
              preferDifferent: opts.preferDifferent,
              provider: opts.provider,
              fallbackToDdgs: opts.fallbackToDdgs,
              context,
            }),
          ];

    let delivered = 0;
    const sentImages: BridgeDeliveredImage[] = [];
    let shouldCommentOnImage = false;
    let lastError: string | undefined;
    let lateReplacements = 0;
    let uploadBlacklistSkips = 0;
    let needsExhaustionReply = false;
    for (const outcome of outcomes) {
      if (!outcome.ok) {
        needsExhaustionReply = false;
        lastError = outcome.error;
        if (delivered === 0) {
          log.info("media:delivery", {
            status: "search_failed",
            queryLen: query.length,
            scope: replyTarget.scope,
            requested,
            confirmedSent: 0,
          });
          recordBridgeAction({
            kind: "image_search_send",
            status: "search_failed",
            conversationId,
            requesterId: opts.requesterId,
            query,
            requestId: trace.handlerId,
            error: outcome.error,
            requestedCount: requested,
            confirmedSentCount: 0,
          });
          await this.transport?.sendText(replyTarget, outcome.error, trace);
        }
        // Keep pending so「发啊」can retry the same subject.
        break;
      }
      const contentSha256 = "downloaded" in outcome && outcome.downloaded
        ? outcome.contentSha256 ?? hashImageBytes(outcome.downloaded.buffer)
        : undefined;
      // Another chat can block an image while the selected batch awaits QQ.
      // Check again just before upload, then fill the skipped slot if possible.
      if (contentSha256 && isImageBlacklisted(contentSha256)) {
        uploadBlacklistSkips++;
        lastError = NO_OTHER_IMAGE;
        needsExhaustionReply = true;
        if (lateReplacements < requested && hasQqReplyBudget(replyTarget, trace)) {
          lateReplacements += 1;
          outcomes.push(await service.findAndDownload(query, conversationId, {
            preferDifferent: true,
            provider: opts.provider,
            fallbackToDdgs: opts.fallbackToDdgs,
            context,
          }));
        }
        continue;
      }
      needsExhaustionReply = false;
      const ok = await this.deliverImageOutcome(
        outcome,
        replyTarget,
        conversationId,
        query,
        trace,
        {
          sessionKey,
          requesterId: opts.requesterId,
          requestedCount: requested,
          originalRequest: opts.commentary?.originalRequest,
          contentSha256,
          sentImages,
          confirmedBefore: delivered,
        },
      );
      if (!ok) {
        lastError = "QQ send failed";
        break;
      }
      delivered += 1;
      shouldCommentOnImage = requested === 1 && outcome.delivery === "image" && !outcome.captureTimeUnverified;
    }

    log.info("media:image_request_complete", {
      requestId: trace.handlerId, requested, confirmedImageSends: sentImages.length,
      confirmedLinkSends: delivered - sentImages.length, uploadBlacklistSkips,
      stopReason: delivered >= requested ? "complete" : lastError === "QQ send failed"
        ? "qq_send_failed" : "unfilled",
    });
    if (needsExhaustionReply && delivered === 0 && hasQqReplyBudget(replyTarget, trace)) {
      await this.transport?.sendText(replyTarget, NO_OTHER_IMAGE, trace);
    }
    // Truthful Bridge-owned accounting — never invent counts for the model/user.
    if (requested > 1 && delivered > 0) {
      const note =
        delivered >= requested
          ? `已发送 ${delivered} 张。`
          : `请求 ${requested} 张，实际发送 ${delivered} 张${lastError ? "（其余未发出）" : "。"}`;
      log.info("media:delivery_batch", {
        status: delivered >= requested ? "complete" : "partial",
        requested,
        confirmedSent: delivered,
        queryLen: query.length,
        scope: replyTarget.scope,
      });
      // Image-only batches are already durable. Link-only or mixed batches
      // still need the final count, including the confirmed links.
      if (sentImages.length !== delivered) {
        recordBridgeAction({
          kind: "image_search_send",
          status: "sent",
          conversationId,
          requesterId: opts.requesterId,
          query,
          originalRequest: opts.commentary?.originalRequest,
          requestId: trace.handlerId,
          images: sentImages,
          at: sentImages.at(-1)?.sentAt,
          delivered: true,
          requestedCount: requested,
          confirmedSentCount: delivered,
        });
      }
      await this.transport?.sendText(replyTarget, note, trace);
    }
    return shouldCommentOnImage;
  }

  private async deliverImageOutcome(
    outcome: Extract<
      import("../media/service.js").ImageFindOutcome,
      { ok: true }
    >,
    replyTarget: ReplyTarget,
    conversationId: string,
    query: string,
    trace: PipelineTrace,
    opts: {
      sessionKey?: string;
      requesterId?: string;
      requestedCount?: number;
      originalRequest?: string;
      contentSha256?: string;
      sentImages: BridgeDeliveredImage[];
      confirmedBefore: number;
    },
  ): Promise<boolean> {
    const sessionKey = opts.sessionKey ?? conversationId;
    const internalAttr =
      ("attribution" in outcome && outcome.attribution) ||
      ("caption" in outcome && outcome.caption) ||
      outcome.hit.attribution;

    // Link-only delivery: text with source URL, no QQ redistrib.
    if (
      outcome.delivery === "link" ||
      !("downloaded" in outcome && outcome.downloaded)
    ) {
      const ok = await this.transport?.sendText(
        replyTarget,
        ["caption" in outcome ? outcome.caption : "", outcome.captureTimeUnverified ? CAPTURE_TIME_NOTE : undefined]
          .filter(Boolean).join("\n"),
        trace,
      );
      if (!ok) {
        recordBridgeAction({
          kind: "image_search_send",
          status: "send_failed",
          conversationId,
          requesterId: opts.requesterId,
          query,
          requestId: trace.handlerId,
          title: outcome.hit.title,
          provider: outcome.hit.provider,
          imageId: outcome.hit.id,
          attribution: internalAttr,
          error: "QQ sendText (link) failed",
        });
        return false;
      }
      log.info("media:delivery", {
        status: "sent_link",
        queryLen: query.length,
        scope: replyTarget.scope,
        provider: outcome.hit.provider,
      });
      recordBridgeAction({
        kind: "image_search_send",
        status: "sent",
        conversationId,
        requesterId: opts.requesterId,
        query,
        requestId: trace.handlerId,
        title: outcome.hit.title,
        provider: outcome.hit.provider,
        imageId: outcome.hit.id,
        attribution: internalAttr,
        deliveryKind: "link",
        delivered: true,
        requestedCount: opts.requestedCount,
        confirmedSentCount: 1,
      });
      rememberSentImage(conversationId, outcome.hit.id, outcome.hit.url);
      rememberImageDelivered(sessionKey, query, {
        provider: outcome.hit.provider,
        batchComplete: (opts.requestedCount ?? 1) <= 1,
      });
      return true;
    }

    const transport = this.transport as
      | (QqTransport & {
          sendImageBuffer?: QqTransport["sendImageBuffer"];
        })
      | undefined;
    if (!transport?.sendImageBuffer) {
      recordBridgeAction({
        kind: "image_search_send",
        status: "send_failed",
        conversationId,
        requesterId: opts.requesterId,
        query,
        requestId: trace.handlerId,
        title: outcome.hit.title,
        provider: outcome.hit.provider,
        imageId: outcome.hit.id,
        attribution: internalAttr,
        error: "transport cannot send images",
      });
      await this.transport?.sendText(
        replyTarget,
        "当前传输层无法发送图片。",
        trace,
      );
      return false;
    }

    const credit = formatMinimalVisibleCredit(outcome.hit);
    const content = [
      credit && !containsTechnicalAttributionText(credit) ? credit : undefined,
      outcome.captureTimeUnverified ? CAPTURE_TIME_NOTE : undefined,
    ].filter(Boolean).join("\n");
    const image: BridgeDeliveredImage = {
      imageId: outcome.hit.id,
      contentSha256: opts.contentSha256,
      provider: outcome.hit.provider,
      title: outcome.hit.title,
    };
    const ok = await transport.sendImageBuffer(
      replyTarget,
      outcome.downloaded.buffer,
      {
        trace,
        content: content || undefined,
        onReceipt: (id, refIdx) => {
          image.qqMessageId = id;
          image.qqRefIdx = refIdx;
        },
      },
    );
    if (!ok) {
      log.info("media:delivery", {
        status: "send_failed",
        queryLen: query.length,
        scope: replyTarget.scope,
        provider: outcome.hit.provider,
      });
      recordBridgeAction({
        kind: "image_search_send",
        status: "send_failed",
        conversationId,
        requesterId: opts.requesterId,
        query,
        title: outcome.hit.title,
        provider: outcome.hit.provider,
        imageId: outcome.hit.id,
        attribution: internalAttr,
        requestId: trace.handlerId,
        error: "QQ sendImage failed",
      });
      await this.transport?.sendText(
        replyTarget,
        "图片发送失败，请稍后再试。",
        trace,
      );
      return false;
    }

    // Persist each confirmed receipt immediately, before the next send or commentary.
    image.sentAt = new Date().toISOString();
    opts.sentImages.push(image);
    recordBridgeAction({
      kind: "image_search_send",
      status: "sent",
      conversationId,
      requesterId: opts.requesterId,
      query,
      originalRequest: opts.originalRequest,
      requestId: trace.handlerId,
      at: image.sentAt,
      images: opts.sentImages,
      deliveryKind: "image",
      title: outcome.hit.title,
      provider: outcome.hit.provider,
      imageId: outcome.hit.id,
      attribution: internalAttr,
      delivered: true,
      requestedCount: opts.requestedCount ?? 1,
      confirmedSentCount: opts.confirmedBefore + 1,
    });
    log.info("media:delivery", {
      status: "sent",
      queryLen: query.length,
      scope: replyTarget.scope,
      provider: outcome.hit.provider,
      bytes: outcome.downloaded.byteLength,
    });
    rememberSentImage(conversationId, outcome.hit.id, outcome.hit.url);
    rememberImageDelivered(sessionKey, query, {
      provider: outcome.hit.provider,
      batchComplete: (opts.requestedCount ?? 1) <= 1,
    });
    return true;
  }

  private async runAgentTurn(
    text: string,
    replyTarget: ReplyTarget,
    sessionId: string,
    trace: PipelineTrace,
    conversationId?: string,
    quotedText?: string,
  ): Promise<void> {
    if (!this.adapter || !this.transport) return;

    // Queue silently when busy — do not send an extra QQ status message
    // (that previously looked like a duplicate reply under concurrent delivery).
    if (globalTurnLock.isBusy()) {
      log.info("pipeline:turn_queued", {
        handlerId: trace.handlerId,
        messageId: trace.messageId,
      });
    }

    await globalTurnLock.run(async () => {
      if (!hasQqReplyBudget(replyTarget, trace)) return;
      const latency =
        (trace as PipelineTrace & { latency?: LatencyTrace }).latency ??
        new LatencyTrace("qq_message");
      latency.mark("queue_enter");

      const gate = new TurnReplyGate();
      trace.beginTurn(sessionId);
      // Do not block the agent turn on typing indicator RTT.
      void this.transport!.sendTyping(replyTarget, trace).catch(() => undefined);
      const adapter = this.adapter!;

      const pref = conversationId
        ? getConversationModel(conversationId)
        : undefined;
      const modelId =
        pref && pref.backend === adapter.kind ? pref.modelId : undefined;

      latency.mark("prompt_sent");
      let sawFirst = false;
      const conv = conversationId ?? `${replyTarget.scope}:${replyTarget.targetId}`;
      // Bridge action facts only when the user is asking about delivery / prior images.
      // Unrelated chat must not see IMAGE_SENT notes (false “终于发对了” claims).
      const userFacing = stripModelPromptMetadata(text);
      const actionsNote = shouldInjectBridgeActionsTurnNote(userFacing)
        ? formatBridgeActionsTurnNote(conv)
        : "";
      const quoteNote = quotedText ? formatQqQuotedTextNote(quotedText) : "";
      const promptForModel = [quoteNote, actionsNote, text].filter(Boolean).join("\n\n");
      // Note utterance before ensureClient so Culture retrieval can use this turn's text
      // at session start/rotation (still injected once — not every subsequent turn).
      try {
        const { getCultureManager } = await import("../culture/manager.js");
        getCultureManager().noteUserText(conv, stripModelPromptMetadata(text));
      } catch {
        // Culture optional; never block the turn.
      }
      let authoredMessages: string[] | undefined;
      const reply = adapter.sendAndCollect
        ? await adapter.sendAndCollect(
            promptForModel,
            sessionId,
            {
              onSpawn: () => trace.markSpawn(),
              onReplyMessages: adapter.kind === "codex" ? (messages) => { authoredMessages ??= messages; } : undefined,
              onFinal: () => {
                const n = gate.noteFinal();
                trace.markFinalOutput();
                latency.mark("final_result");
                return n;
              },
            },
            {
              modelId,
              conversationId: conv,
              qqMessageId: trace.messageId,
            },
          )
        : await (async () => {
            trace.markSpawn();
            await adapter.send(promptForModel, sessionId);
            gate.noteFinal();
            trace.markFinalOutput();
            latency.mark("final_result");
            return "(response emitted)";
          })();

      // Capture first-text approximately when partials aren't hooked at runtime level
      if (!sawFirst && reply) {
        latency.mark("first_text");
        sawFirst = true;
      }

      // One claim per final batch. Only explicitly authored messages are split.
      if (reply && reply !== "(response emitted)") {
        const outbound = isEmptyAgentTurnStub(reply)
          ? emptyAgentTurnUserText()
          : reply;
        if (gate.trySend()) {
          const batch = authoredMessages?.length && authoredMessages.length <= 2 ? authoredMessages : [outbound];
          const confirmed: string[] = [];
          for (const message of batch) {
            if (!hasQqReplyBudget(replyTarget, trace)) break;
            const visible = sanitizeForQq(message, this.config.bridge.maxQqReplyChars, true);
            if (!visible) break;
            try {
              if (!(await this.transport!.sendText(replyTarget, visible, trace))) break;
              confirmed.push(visible);
            } catch {
              // A timeout can mean QQ already delivered this message. Never
              // retry or let the inbound error handler add another reply.
              break;
            }
          }
          if (!confirmed.length) return;
          latency.mark("qq_outbound");
          // Do not archive synthetic empty-turn stubs as conversational Memory.
          if (isEmptyAgentTurnStub(reply)) {
            log.info("pipeline:empty_agent_turn", {
              handlerId: trace.handlerId,
              conversationId: conv,
            });
            return;
          }
          // Persist successful turn for Memory archive (Bridge-owned; not full Claude replay).
          try {
            const { getMemoryManager } = await import("../memory/manager.js");
            const mem = getMemoryManager();
            mem.commitTurn({
              conversationId: conv,
              // Do not archive Bridge action notes as user Memory.
              userText: stripModelPromptMetadata(text),
              assistantText: confirmed.join("\n\n"),
              qqMessageId: trace.messageId,
            });
            try {
              const { getCultureManager } = await import("../culture/manager.js");
              getCultureManager().ingestUserUtterance({
                conversationId: conv,
                text: stripModelPromptMetadata(text),
              });
            } catch (cerr) {
              log.warn("culture:ingest_failed", {
                error: (cerr as Error).message,
              });
            }
            const maybeRotate = (
              adapter as unknown as {
                maybeRotateSession?: (id: string) => Promise<boolean>;
              }
            ).maybeRotateSession;
            if (adapter.kind === "claude" && typeof maybeRotate === "function") {
              await maybeRotate.call(adapter, conv);
            }
          } catch (err) {
            log.warn("memory:commit_or_rotate_failed", {
              error: (err as Error).message,
            });
          }
        } else {
          trace.markOutbound("skipped");
          log.warn("pipeline:outbound_suppressed_extra_final", {
            handlerId: trace.handlerId,
            turnId: trace.turnId,
            finals: gate.finals,
          });
        }
      } else if (!adapter.sendAndCollect) {
        if (gate.trySend()) {
          await this.transport!.sendText(
            replyTarget,
            "(No textual response captured from agent)",
            trace,
          );
          latency.mark("qq_outbound");
        }
      }

      const transport = this.config.agents.agent?.transport ?? "oneshot";
      latency.summarize({
        handlerId: trace.handlerId,
        turnId: trace.turnId,
        transport,
      });

      // Oneshot: ACP adapter records its own usage; oneshot rarely exposes tokens.
      if (adapter.kind === "agent" && transport === "oneshot") {
        const finalAt = latency.marks.get("final_result");
        const promptAt = latency.marks.get("prompt_sent");
        recordTurnUsage(
          buildTurnUsageRecord({
            turnId: trace.turnId ?? randomUUID(),
            backend: adapter.displayName,
            transport: "oneshot",
            modelId,
            sessionId: adapter.getSessionId(),
            conversationId,
            latencyMs:
              finalAt != null && promptAt != null ? finalAt - promptAt : undefined,
            thresholds: this.config.bridge.usageWarnings,
          }),
        );
      }

      this.schedulePersistActive(
        adapter.kind,
        adapter.getSessionId(),
        this.config.active?.cwd ?? process.cwd(),
        this.config.active?.customName,
      );
    });
  }

  /** Debounce config/runtime writes so hot turns aren't blocked on sync FS. */
  private schedulePersistActive(
    agent: AgentKind,
    sessionId: string | undefined,
    cwd: string,
    customName?: string,
  ): void {
    this.pendingPersist = { agent, sessionId, cwd, customName };
    // Keep in-memory view fresh immediately
    this.config.active = { agent, sessionId, cwd, customName };
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flushPersistActive();
    }, 750);
  }

  private flushPersistActive(): void {
    const pending = this.pendingPersist;
    if (!pending) return;
    this.pendingPersist = undefined;
    const cfg = loadConfig();
    cfg.active = {
      agent: pending.agent,
      sessionId: pending.sessionId,
      cwd: pending.cwd,
      customName: pending.customName,
    };
    saveConfig(cfg);
    this.config = getConfigWithSecrets();
    this.writeRuntimeState();
  }

  private persistActive(
    agent: AgentKind,
    sessionId: string | undefined,
    cwd: string,
    customName?: string,
  ): void {
    this.pendingPersist = { agent, sessionId, cwd, customName };
    this.flushPersistActive();
  }

  private writeRuntimeState(): void {
    ensureDataDirs();
    fs.writeFileSync(statePath(), JSON.stringify(this.getStatus(), null, 2), "utf8");
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.flushPersistActive();
    await this.adapter?.stop();
    this.adapter = undefined;
    await this.transport?.stop();
    this.transport = undefined;
    this.writeRuntimeState();
    log.info("Bridge stopped");
  }
}

let singleton: BridgeRuntime | undefined;

export function getRuntime(): BridgeRuntime {
  if (!singleton) singleton = new BridgeRuntime();
  return singleton;
}

/** Test-only reset */
export function resetRuntimeForTests(): void {
  singleton = undefined;
}
