export * as AntigravitySessions from "./sessions.js"

import type {
  AgentCapabilities,
  McpServer,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import type { AntigravityIO } from "./io.js"
import { AntigravityMcpBridge } from "./mcp-bridge.js"
import { AntigravityProbe } from "./probe.js"
import { AntigravityTranslate } from "./translate.js"

const IDLE_MS = 15 * 60_000

const StoredSession = Schema.Struct({
  acpSessionID: Schema.String,
  lastMessageID: Schema.optionalKey(Schema.String),
  modelID: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  mode: Schema.optionalKey(Schema.String),
})
export type StoredSession = typeof StoredSession.Type

export interface ActiveTurn {
  readonly onUpdate: (notification: SessionNotification) => Promise<void> | void
  readonly onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

export interface LiveSession {
  readonly sessionID: string
  readonly cwd: string
  readonly acpSessionID: string
  readonly handle: AntigravityIO.Handle
  readonly probe: AntigravityProbe.Result
  readonly capabilities?: AgentCapabilities
  readonly mcpBridge?: AntigravityMcpBridge.Bridge
  recreated: boolean
  modelID?: string
  effort?: string
  mode?: string
  lastMessageID?: string
  turn?: ActiveTurn
  idleTimer?: ReturnType<typeof setTimeout>
}

export interface AcquireInput {
  readonly sessionID: string
  readonly executable: string
  readonly cwd: string
  readonly mcpServers: (capabilities: AgentCapabilities | undefined) => readonly McpServer[]
  readonly bridgeTurn?: AntigravityMcpBridge.TurnBinding
}

export interface Interface {
  readonly acquire: (input: AcquireInput) => Effect.Effect<LiveSession, Error>
  readonly save: (sessionID: string, value: StoredSession) => Effect.Effect<void>
  readonly read: (sessionID: string) => Effect.Effect<StoredSession | undefined>
  readonly idle: (sessionID: string) => Effect.Effect<void>
  readonly retire: (sessionID: string) => Effect.Effect<void>
  readonly remove: (sessionID: string) => Effect.Effect<void>
}

export interface Registry {
  readonly attach: (input: {
    readonly io: AntigravityIO.Interface
    readonly storage: Context["storage"]
    readonly idleMs?: number
  }) => Effect.Effect<Interface>
  readonly close: () => Promise<void>
}

const sessionKey = (sessionID: string) => `acp-session:${sessionID}`

export function registry(): Registry {
  const live = new Map<string, LiveSession>()

  const closeEntry = async (sessionID: string) => {
    const entry = live.get(sessionID)
    if (!entry) return
    live.delete(sessionID)
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    await entry.mcpBridge?.close().catch(() => undefined)
    await entry.handle.close().catch(() => undefined)
  }

  return {
    attach: ({ io, storage, idleMs = IDLE_MS }) =>
      Effect.sync(() => {
        const read = Effect.fn("AntigravitySessions.read")(function* (sessionID: string) {
          const decoded = Schema.decodeUnknownOption(StoredSession)(yield* storage.get(sessionKey(sessionID)))
          return Option.getOrUndefined(decoded)
        })

        const save = Effect.fn("AntigravitySessions.save")(function* (sessionID: string, value: StoredSession) {
          yield* storage.set(sessionKey(sessionID), value)
        })

        const clearIdle = (entry: LiveSession) => {
          if (!entry.idleTimer) return
          clearTimeout(entry.idleTimer)
          entry.idleTimer = undefined
        }

        const scheduleIdle = (entry: LiveSession) => {
          clearIdle(entry)
          entry.idleTimer = setTimeout(() => {
            void closeEntry(entry.sessionID)
          }, idleMs)
          entry.idleTimer.unref()
        }

        const acquire: Interface["acquire"] = Effect.fn("AntigravitySessions.acquire")(function* (input) {
          const existing = live.get(input.sessionID)
          if (existing && existing.cwd === input.cwd) {
            clearIdle(existing)
            existing.recreated = false
            if (input.bridgeTurn) existing.mcpBridge?.bind(input.bridgeTurn)
            return existing
          }
          if (existing) yield* Effect.promise(() => closeEntry(input.sessionID))

          const stored = yield* read(input.sessionID)
          let current: LiveSession | undefined
          const handle = yield* Effect.tryPromise({
            try: () =>
              io.open({
                executable: input.executable,
                cwd: input.cwd,
                env: io.env(),
                handlers: {
                  onUpdate: (notification) => current?.turn?.onUpdate(notification),
                  onPermission: (request) =>
                    current?.turn
                      ? current.turn.onPermission(request)
                      : Promise.resolve(AntigravityTranslate.cancelledPermission()),
                },
              }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          })

          const init = yield* Effect.tryPromise({
            try: () =>
              handle.connection.agent.request("initialize", {
                protocolVersion: 1,
                clientCapabilities: {
                  fs: { readTextFile: false, writeTextFile: false },
                  terminal: false,
                },
                clientInfo: { name: "opencode", version: "1.0.0" },
              }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }).pipe(Effect.tapError(() => Effect.promise(() => handle.close())))

          const capabilities = init.agentCapabilities
          const mcpBridge =
            capabilities?.mcpCapabilities?.http === true && input.bridgeTurn
              ? yield* Effect.tryPromise({
                  try: () => AntigravityMcpBridge.start(input.bridgeTurn!.snapshot.definitions),
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                }).pipe(Effect.tapError(() => Effect.promise(() => handle.close())))
              : undefined
          mcpBridge?.bind(input.bridgeTurn)
          const mcpServers = [
            ...input.mcpServers(capabilities),
            ...(mcpBridge ? [mcpBridge.serverConfig()] : []),
          ]
          const opened = yield* openOrResume({
            handle,
            cwd: input.cwd,
            mcpServers,
            capabilities,
            stored,
          }).pipe(
            Effect.tapError(() =>
              Effect.promise(async () => {
                await mcpBridge?.close().catch(() => undefined)
                await handle.close().catch(() => undefined)
              }),
            ),
          )

          const entry: LiveSession = {
            sessionID: input.sessionID,
            cwd: input.cwd,
            acpSessionID: opened.acpSessionID,
            handle,
            probe: opened.probe,
            capabilities,
            ...(mcpBridge ? { mcpBridge } : {}),
            recreated: opened.recreated,
            modelID: opened.recreated ? opened.probe.currentModelID : (stored?.modelID ?? opened.probe.currentModelID),
            effort: opened.recreated ? opened.probe.currentEffort : (stored?.effort ?? opened.probe.currentEffort),
            mode: opened.recreated ? opened.probe.currentModeID : (stored?.mode ?? opened.probe.currentModeID),
            lastMessageID: opened.recreated ? undefined : stored?.lastMessageID,
          }
          current = entry
          live.set(input.sessionID, entry)
          return entry
        })

        const idle = (sessionID: string) =>
          Effect.sync(() => {
            const entry = live.get(sessionID)
            if (!entry) return
            entry.turn = undefined
            entry.mcpBridge?.bind(undefined)
            scheduleIdle(entry)
          })

        const retire = (sessionID: string) => Effect.promise(() => closeEntry(sessionID))

        const remove = (sessionID: string) =>
          Effect.promise(() => closeEntry(sessionID)).pipe(Effect.andThen(storage.remove(sessionKey(sessionID))))

        return {
          acquire,
          save,
          read,
          idle,
          retire,
          remove,
        } satisfies Interface
      }),
    close: async () => {
      await Promise.all([...live.keys()].map((id) => closeEntry(id)))
    },
  }
}

const openOrResume = Effect.fnUntraced(function* (input: {
  readonly handle: AntigravityIO.Handle
  readonly cwd: string
  readonly mcpServers: McpServer[]
  readonly capabilities?: AgentCapabilities
  readonly stored?: StoredSession
}) {
  if (input.stored?.acpSessionID && input.capabilities?.loadSession === true) {
    const resumed = yield* Effect.tryPromise({
      try: () =>
        input.handle.connection.agent.request("session/load", {
          sessionId: input.stored!.acpSessionID,
          cwd: input.cwd,
          mcpServers: input.mcpServers,
        }),
      catch: (cause) => cause,
    }).pipe(Effect.exit)
    if (resumed._tag === "Success") {
      return {
        acpSessionID: input.stored.acpSessionID,
        recreated: false,
        probe: AntigravityProbe.parseSession(
          { sessionId: input.stored.acpSessionID, ...resumed.value },
          { capabilities: input.capabilities },
        ),
      }
    }
    const failure = resumed.cause
    const raw = extractError(failure)
    if (!AntigravityProbe.isSessionNotFound(raw)) {
      return yield* Effect.fail(raw instanceof Error ? raw : new Error(String(raw)))
    }
  }
  const created = yield* Effect.tryPromise({
    try: () =>
      input.handle.connection.agent.request("session/new", {
        cwd: input.cwd,
        mcpServers: input.mcpServers,
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
  return {
    acpSessionID: created.sessionId,
    recreated: true,
    probe: AntigravityProbe.parseSession(created, { capabilities: input.capabilities }),
  }
})

function extractError(cause: unknown): unknown {
  if (cause && typeof cause === "object" && "reasons" in cause && Array.isArray(cause.reasons)) {
    const first = cause.reasons[0]
    if (first && typeof first === "object" && "error" in first) return first.error
  }
  return cause
}
