export * as AntigravityRunner from "./runner.js"

import type { RequestPermissionResponse, SessionNotification, ToolKind } from "@agentclientprotocol/sdk"
import { Usage } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Document } from "@opencode/schema/config"
import type { ServerConfig } from "@opencode/schema/mcp"
import { Clock, Effect } from "effect"
import { Bus } from "../../../bus.js"
import { Config } from "../../../config.js"
import { Mcp } from "../../../mcp/index.js"
import { Permission } from "../../../permission.js"
import { AbsolutePath } from "../../../schema.js"
import type { AcpAgent } from "../../../session/acp-agent.js"
import { StepFailedError } from "../../../session/error.js"
import { SessionEvent } from "../../../session/event.js"
import type { SessionRunner } from "../../../session/runner/index.js"
import { createStreamEventPublisher } from "../../../session/runner/publish-stream-event.js"
import { SessionUsage } from "../../../session/usage.js"
import type { AntigravityIO } from "./io.js"
import { AntigravityMcpBridge } from "./mcp-bridge.js"
import { AntigravityProbe } from "./probe.js"
import { AntigravityProvider } from "./provider.js"
import type { AntigravitySessions, LiveSession } from "./sessions.js"
import type { AntigravityStatus } from "./status.js"
import { AntigravityTranslate } from "./translate.js"

const ZERO_USAGE = Usage.make({
  outputTokens: 0,
  reasoningTokens: 0,
  nonCachedInputTokens: 0,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
})

export const make = (input: {
  readonly io: AntigravityIO.Interface
  readonly bus: Bus.Interface
  readonly config: Config.Interface
  readonly mcp: Mcp.Interface
  readonly permission: Permission.Interface
  readonly status: AntigravityStatus.Interface
  readonly sessions: AntigravitySessions.Interface
  readonly storage: Context["storage"]
  readonly defaultDirectory: string
}): AcpAgent.Handler => ({
  runStep: (step): Effect.Effect<boolean, SessionRunner.RunError> =>
    Effect.gen(function* () {
      const executable = input.io.which()
      if (!executable) {
        yield* input.status.report({ type: "missing" })
        return yield* new StepFailedError({
          error: {
            type: "provider",
            message: `Antigravity CLI (agy) is not installed. Install it, then run \`${AntigravityProbe.LOGIN_COMMAND}\`.`,
          },
        })
      }

      const cwd = step.cwd?.absolute ?? AbsolutePath.make(input.defaultDirectory)
      const connectedMcp = yield* readConnectedMcp(input.mcp, input.config)
      const context = yield* Effect.context<never>()
      const run = Effect.runPromiseWith(context)
      const bridgeTurn: AntigravityMcpBridge.TurnBinding | undefined = step.tools
        ? {
            sessionID: step.session.id,
            agent: step.agent.id,
            assistantMessageID: step.assistantMessageID,
            snapshot: step.tools,
            run,
          }
        : undefined
      const live = yield* input.sessions
        .acquire({
          sessionID: step.session.id,
          executable,
          cwd,
          mcpServers: (capabilities) => AntigravityTranslate.mcpServers(connectedMcp, capabilities),
          ...(bridgeTurn ? { bridgeTurn } : {}),
        })
        .pipe(
          Effect.mapError((error) => {
            if (AntigravityProbe.isAuthRequired(error)) {
              return new StepFailedError({
                error: {
                  type: "provider",
                  message: `Sign in with \`${AntigravityProbe.LOGIN_COMMAND}\`, then reconnect Antigravity (ACP).`,
                },
              })
            }
            return new StepFailedError({
              error: {
                type: "provider",
                message: error.message,
              },
            })
          }),
        )

      const catalog = yield* AntigravityProvider.readCatalog(input.storage)
      const modelMeta =
        live.probe.models.find((m) => m.id === step.model.ref.id) ??
        catalog.models.find((m) => m.id === step.model.ref.id)

      yield* applySessionOptions(live, {
        modelID: step.model.ref.id,
        modelConfigID: modelMeta?.source === "config_option" ? modelMeta.configID : undefined,
        effort: step.model.ref.variant,
        effortConfigID: modelMeta?.effortConfigID,
        mode: AntigravityTranslate.modeForAgent(step.agent.id),
      })

      const hostInstructions =
        live.recreated && live.mcpBridge
          ? AntigravityMcpBridge.buildHostInstructions(step.tools?.definitions ?? [])
          : undefined
      const prompt = AntigravityTranslate.promptBlocks(
        step.messages,
        live.lastMessageID,
        live.recreated,
        hostInstructions,
      )
      if (prompt.blocks.length === 0) {
        live.mcpBridge?.bind(undefined)
        return false
      }

      const started = yield* Clock.currentTimeMillis
      const publisher = createStreamEventPublisher(input.bus, {
        sessionID: step.session.id,
        assistantMessageID: step.assistantMessageID,
        agent: step.agent.id,
        model: step.model.ref,
        credentialID: step.model.credentialID,
        metadataKey: AntigravityProvider.ID,
        started,
      })

      const openTools = new Map<string, { name: string; kind: ToolKind | null | undefined; settled: boolean }>()
      let textOpen = false
      let reasoningOpen = false
      let cancelled = false
      const pendingPermissions = new Set<(response: RequestPermissionResponse) => void>()

      const ensureTextClosed = async () => {
        if (!textOpen) return
        textOpen = false
        await run(publisher.publish({ type: "text-end", id: "acp-text" }))
      }
      const ensureReasoningClosed = async () => {
        if (!reasoningOpen) return
        reasoningOpen = false
        await run(publisher.publish({ type: "reasoning-end", id: "acp-reasoning" }))
      }

      const onUpdate = async (notification: SessionNotification) => {
        const update = notification.update
        if (update.sessionUpdate === "agent_thought_chunk") {
          const chunk = AntigravityTranslate.extractChunkText(update.content)
          if (!chunk) return
          await ensureTextClosed()
          if (!reasoningOpen) {
            reasoningOpen = true
            await run(publisher.publish({ type: "reasoning-start", id: "acp-reasoning" }))
          }
          await run(publisher.publish({ type: "reasoning-delta", id: "acp-reasoning", text: chunk }))
          return
        }
        if (update.sessionUpdate === "agent_message_chunk") {
          const chunk = AntigravityTranslate.extractChunkText(update.content)
          if (!chunk) return
          await ensureReasoningClosed()
          if (!textOpen) {
            textOpen = true
            await run(publisher.publish({ type: "text-start", id: "acp-text" }))
          }
          await run(publisher.publish({ type: "text-delta", id: "acp-text", text: chunk }))
          return
        }
        if (update.sessionUpdate === "tool_call") {
          await ensureTextClosed()
          await ensureReasoningClosed()
          const id = update.toolCallId
          const name = AntigravityTranslate.toolName(update.kind, update.title, update.rawInput)
          openTools.set(id, { name, kind: update.kind, settled: false })
          await run(
            publisher.publish({
              type: "tool-call",
              id,
              name,
              input: AntigravityTranslate.toolInputRecord(update.title, update.rawInput, update.locations),
              providerExecuted: true,
            }),
          )
          const metadata = AntigravityTranslate.toolMetadata(update.status, update.title, update.content)
          if (Object.keys(metadata).length > 0) {
            await run(publisher.progress(id, metadata))
          }
          if (update.status === "completed" || update.status === "failed") {
            const entry = openTools.get(id)
            if (entry && !entry.settled) {
              entry.settled = true
              await publishToolOutcome(run, publisher, id, name, update.status, update.title, update.content)
            }
          }
          return
        }
        if (update.sessionUpdate === "tool_call_update") {
          const id = update.toolCallId
          const existing = openTools.get(id)
          const name = existing?.name ?? AntigravityTranslate.toolName(update.kind, update.title, update.rawInput)
          if (!existing) {
            await ensureTextClosed()
            await ensureReasoningClosed()
            openTools.set(id, { name, kind: update.kind, settled: false })
            await run(
              publisher.publish({
                type: "tool-call",
                id,
                name,
                input: AntigravityTranslate.toolInputRecord(update.title, update.rawInput, update.locations),
                providerExecuted: true,
              }),
            )
          }
          const entry = openTools.get(id)!
          if (entry.settled) return
          const metadata = AntigravityTranslate.toolMetadata(update.status, update.title, update.content)
          if (update.status === "completed" || update.status === "failed") {
            entry.settled = true
            await publishToolOutcome(run, publisher, id, entry.name, update.status, update.title, update.content)
            return
          }
          if (Object.keys(metadata).length > 0) {
            await run(publisher.progress(id, metadata))
          }
        }
      }

      const onPermission = async (
        request: Parameters<AntigravitySessions.ActiveTurn["onPermission"]>[0],
      ): Promise<RequestPermissionResponse> => {
        if (cancelled) return AntigravityTranslate.cancelledPermission()
        // OpenCode's own MCP bridge enforces Permission.Service inside Tool.Snapshot.execute; skip duplicate outer prompts (cf. t3code#38806).
        if (
          live.mcpBridge &&
          AntigravityTranslate.isInternalMcpCall(
            AntigravityMcpBridge.SERVER_NAME,
            request.toolCall.rawInput,
            request.toolCall.title,
          )
        ) {
          return AntigravityTranslate.pickPermissionOption(request.options, "allow")
        }
        const assertInput = AntigravityTranslate.permissionInput(request, {
          sessionID: step.session.id,
          agent: step.agent.id,
          assistantMessageID: step.assistantMessageID,
        })
        return new Promise<RequestPermissionResponse>((resolve) => {
          let done = false
          const settle = (response: RequestPermissionResponse) => {
            if (done) return
            done = true
            pendingPermissions.delete(settle)
            resolve(response)
          }
          pendingPermissions.add(settle)
          void run(
            input.permission.assert(assertInput, { directory: cwd }).pipe(
              Effect.map(() => AntigravityTranslate.pickPermissionOption(request.options, "allow")),
              Effect.catchTags({
                "Permission.BlockedError": () =>
                  Effect.succeed(AntigravityTranslate.pickPermissionOption(request.options, "reject")),
                "Permission.CorrectedError": () =>
                  Effect.succeed(AntigravityTranslate.pickPermissionOption(request.options, "reject")),
                "Session.NotFoundError": () => Effect.succeed(AntigravityTranslate.cancelledPermission()),
              }),
              Effect.catchCause(() =>
                Effect.succeed(AntigravityTranslate.pickPermissionOption(request.options, "reject")),
              ),
            ),
          ).then(settle)
        })
      }

      live.turn = { onUpdate, onPermission }

      const response = yield* Effect.tryPromise({
        try: () =>
          live.handle.connection.agent.request("session/prompt", {
            sessionId: live.acpSessionID,
            prompt: prompt.blocks,
          }),
        catch: (error) => error,
      }).pipe(
        Effect.onInterrupt(() =>
          Effect.promise(async () => {
            cancelled = true
            for (const settle of [...pendingPermissions]) settle(AntigravityTranslate.cancelledPermission())
            await live.handle.connection.agent
              .notify("session/cancel", { sessionId: live.acpSessionID })
              .catch(() => undefined)
            await ensureTextClosed().catch(() => undefined)
            await ensureReasoningClosed().catch(() => undefined)
            await run(publisher.flush()).catch(() => undefined)
            await run(
              publisher.failUnsettledTools({
                type: "aborted",
                message: "Antigravity ACP turn cancelled",
              }),
            ).catch(() => undefined)
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            live.turn = undefined
            live.mcpBridge?.bind(undefined)
          }),
        ),
        Effect.tapError((error) =>
          Effect.gen(function* () {
            if (AntigravityProbe.isAuthRequired(error)) {
              yield* input.status.report({
                type: "needs_auth",
                message: `Sign in with \`${AntigravityProbe.LOGIN_COMMAND}\`, then click Check again.`,
              })
            }
            yield* Effect.promise(ensureTextClosed).pipe(Effect.ignore)
            yield* Effect.promise(ensureReasoningClosed).pipe(Effect.ignore)
            yield* publisher.flush().pipe(Effect.ignore)
            yield* publisher
              .failUnsettledTools({
                type: "provider",
                message: error instanceof Error ? error.message : String(error),
              })
              .pipe(Effect.ignore)
          }),
        ),
        Effect.mapError((error) => {
          if (AntigravityProbe.isAuthRequired(error)) {
            return new StepFailedError({
              error: {
                type: "provider",
                message: `Sign in with \`${AntigravityProbe.LOGIN_COMMAND}\`, then reconnect Antigravity (ACP).`,
              },
            })
          }
          return new StepFailedError({
            error: {
              type: "provider",
              message: error instanceof Error ? error.message : String(error),
            },
          })
        }),
      )

      yield* Effect.promise(ensureTextClosed)
      yield* Effect.promise(ensureReasoningClosed)
      yield* publisher.flush()
      const finish = AntigravityTranslate.mapStopReason(response.stopReason)
      yield* publisher.publish({
        type: "finish",
        reason: finish,
        raw: response.stopReason,
        usage: ZERO_USAGE,
      })
      const usage = SessionUsage.record(ZERO_USAGE, step.model.cost)
      yield* input.bus.publish(SessionEvent.Step.Ended, {
        sessionID: step.session.id,
        assistantMessageID: yield* publisher.startAssistant(),
        finish,
        rawFinish: response.stopReason,
        ...usage,
      })

      if (prompt.latestMessageID) live.lastMessageID = prompt.latestMessageID
      yield* input.sessions.save(step.session.id, {
        acpSessionID: live.acpSessionID,
        ...(live.lastMessageID === undefined ? {} : { lastMessageID: live.lastMessageID }),
        ...(live.modelID === undefined ? {} : { modelID: live.modelID }),
        ...(live.effort === undefined ? {} : { effort: live.effort }),
        ...(live.mode === undefined ? {} : { mode: live.mode }),
      })
      return false
    }).pipe(Effect.withSpan("AntigravityRunner.runStep")),
})

const readConnectedMcp = Effect.fnUntraced(function* (
  mcp: Mcp.Interface,
  config: Config.Interface,
): Effect.fn.Return<AntigravityTranslate.ConnectedMcpConfig[]> {
  const servers = yield* mcp.servers().pipe(Effect.orElseSucceed(() => []))
  const connected = new Set(servers.filter((server) => server.status.status === "connected").map((server) => server.name))
  if (connected.size === 0) return []
  const entries = yield* config.entries().pipe(Effect.orElseSucceed(() => []))
  const configured = new Map<string, ServerConfig>()
  for (const entry of entries) {
    if (entry.type !== "document") continue
    const doc: Document = entry
    for (const [name, server] of Object.entries(doc.info.mcp?.servers ?? {})) {
      if ("type" in server) configured.set(name, server)
      if (!("type" in server)) configured.delete(name)
    }
  }
  return [...connected].flatMap((name) => {
    const server = configured.get(name)
    return server ? [{ name, config: server }] : []
  })
})

const applySessionOptions = Effect.fnUntraced(function* (
  live: LiveSession,
  desired: {
    readonly modelID: string
    readonly modelConfigID?: string
    readonly effort?: string
    readonly effortConfigID?: string
    readonly mode: AntigravityTranslate.ModeTarget
  },
) {
  if (desired.modelID !== live.modelID) {
    const ok = yield* Effect.tryPromise({
      try: async () => {
        if (desired.modelConfigID) {
          await live.handle.connection.agent.request("session/set_config_option", {
            sessionId: live.acpSessionID,
            configId: desired.modelConfigID,
            value: desired.modelID,
          })
          return true
        }
        await live.handle.connection.agent.request("session/set_model", {
          sessionId: live.acpSessionID,
          modelId: desired.modelID,
        })
        return true
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)))
    if (ok) live.modelID = desired.modelID
  }
  if (desired.effort && desired.effortConfigID && desired.effort !== live.effort) {
    const ok = yield* Effect.tryPromise({
      try: async () => {
        await live.handle.connection.agent.request("session/set_config_option", {
          sessionId: live.acpSessionID,
          configId: desired.effortConfigID!,
          value: desired.effort!,
        })
        return true
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)))
    if (ok) live.effort = desired.effort
  }
  const hasMode = live.probe.modes.length === 0 || live.probe.modes.some((mode) => mode.id === desired.mode)
  if (hasMode && desired.mode !== live.mode) {
    const ok = yield* Effect.tryPromise({
      try: async () => {
        await live.handle.connection.agent.request("session/set_mode", {
          sessionId: live.acpSessionID,
          modeId: desired.mode,
        })
        return true
      },
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)))
    if (ok) live.mode = desired.mode
  }
})

async function publishToolOutcome(
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>,
  publisher: ReturnType<typeof createStreamEventPublisher>,
  id: string,
  name: string,
  status: "completed" | "failed",
  title: string | null | undefined,
  content: Parameters<typeof AntigravityTranslate.extractToolText>[0],
) {
  const output = AntigravityTranslate.extractToolText(content) || title || status
  await run(
    publisher.publish({
      type: "tool-result",
      id,
      name,
      result: status === "failed" ? { type: "error", value: output } : { type: "text", value: output },
      providerExecuted: true,
    }),
  )
}
