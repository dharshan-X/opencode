import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Flag } from "@opencode/core/flag"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ID, make } from "@opencode/core/plugin/provider/antigravity-acp/index"
import { AntigravityIntegration } from "@opencode/core/plugin/provider/antigravity-acp/integration"
import type { AntigravityIO } from "@opencode/core/plugin/provider/antigravity-acp/io"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity-acp/provider"
import { AntigravitySessions } from "@opencode/core/plugin/provider/antigravity-acp/sessions"
import { Session } from "@opencode/core/session"
import { AcpAgent } from "@opencode/core/session/acp-agent"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionSchema } from "@opencode/core/session/schema"
import { Npm } from "@opencode/util/npm"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { testEffect } from "../../../lib/effect"
import { waitUntil } from "../../../lib/eventually"
import { makePluginTestLayer } from "../../fixture"
import { createFakeIO } from "./fake-io"

const flagLayer = (enabled: boolean) =>
  Layer.succeed(
    Flag.Service,
    Flag.Service.of({
      current: () => ({} as ReturnType<Flag.Interface["current"]>),
      changes: () => Stream.empty,
      all: Effect.succeed({} as ReturnType<Flag.Interface["current"]>),
      enabled: (key) => Effect.succeed(enabled && key === "antigravity_acp"),
      fullCodeMode: () => Effect.succeed(false),
    }),
  )

const pendingCallbacks = { entered: undefined as (() => void) | undefined }

const makePermissionLayer = (assert: Permission.Interface["assert"]) =>
  Layer.succeed(
    Permission.Service,
    Permission.Service.of({
      close: Effect.void,
      ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
      assert,
      assertNotDenied: () => Effect.void,
      allows: () => Effect.succeed(false),
      reply: () => Effect.void,
      get: () => Effect.succeed(undefined),
      forSession: () => Effect.succeed([]),
      list: () => Effect.succeed([]),
      nested: () => Effect.void,
    }),
  )

const pendingPermissionLayer = makePermissionLayer(() =>
  Effect.sync(() => {
    pendingCallbacks.entered?.()
  }).pipe(Effect.andThen(Effect.never)),
)

const denyPermissionLayer = makePermissionLayer((input) =>
  Effect.fail(
    new Permission.BlockedError({
      rules: [],
      permission: input.action,
      resources: input.resources,
      reason: "denied by test policy",
    }),
  ),
)

const npmAddCalls: string[] = []
const npmSpyLayer = Layer.succeed(
  Npm.Service,
  Npm.Service.of({
    add: (name) =>
      Effect.sync(() => {
        npmAddCalls.push(name)
        return { directory: "", name }
      }),
    resolve: (name) => Effect.succeed({ directory: "", name }),
    check: () => Effect.succeed(false),
    update: (name) => Effect.succeed({ directory: "", name }),
    follows: () => Effect.succeed(false),
    reject: () => Effect.succeed(false),
    which: () => Effect.undefined,
  }),
)

const it = testEffect(makePluginTestLayer(undefined, undefined, [Flag.node.replace(flagLayer(true))]))
const itDisabled = testEffect(makePluginTestLayer(undefined, undefined, [Flag.node.replace(flagLayer(false))]))
const itPending = testEffect(
  makePluginTestLayer(pendingPermissionLayer, undefined, [Flag.node.replace(flagLayer(true))]),
)
const itDeny = testEffect(makePluginTestLayer(denyPermissionLayer, undefined, [Flag.node.replace(flagLayer(true))]))
const itNpmSpy = testEffect(
  makePluginTestLayer(undefined, undefined, [Flag.node.replace(flagLayer(true)), Npm.node.replace(npmSpyLayer)]),
)

const addPlugin = Effect.fn(function* (io: AntigravityIO.Interface) {
  const registry = AntigravitySessions.registry()
  yield* Effect.addFinalizer(() => Effect.promise(() => registry.close()))
  const host = yield* PluginHost.make(yield* Plugin.Service, ID)
  yield* make(io, registry).effect(host)
  return registry
})

const connectIntegration = Effect.gen(function* () {
  const credentials = yield* Credential.Service
  const integrations = yield* Integration.Service
  const credential = yield* credentials.create({
    integrationID: Integration.ID.make(AntigravityProvider.ID),
    value: { type: "external", methodID: Integration.MethodID.make(AntigravityIntegration.METHOD_ID) },
  })
  yield* integrations.connection.activate(credential.id)
})

const createSession = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const location = yield* Location.Service
  return {
    location,
    session: yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) }),
  }
})

function makeStepInput(overrides: {
  readonly session: SessionSchema.Info
  readonly directory: AcpAgent.StepInput["cwd"] extends infer C ? (C extends { absolute: infer A } ? A : never) : never
  readonly modelID?: string
  readonly variant?: string
  readonly agentID?: string
  readonly messages: SessionMessage.Info[]
}) {
  const modelID = Model.ID.make(overrides.modelID ?? "gemini-helium")
  const agentID = Agent.ID.make(overrides.agentID ?? "build")
  const ref = Model.Ref.make({
    providerID: AntigravityProvider.ID,
    id: modelID,
    ...(overrides.variant ? { variant: Model.VariantID.make(overrides.variant) } : {}),
  })
  return {
    session: overrides.session,
    agent: {
      id: agentID,
      info: Agent.Info.default(agentID),
    } as unknown as AcpAgent.StepInput["agent"],
    model: {
      ref,
      cost: [],
      model: { id: modelID, provider: AntigravityProvider.ID, api: {} },
    } as unknown as SessionRunnerModel.Resolved,
    messages: overrides.messages,
    cwd: { absolute: overrides.directory } as AcpAgent.StepInput["cwd"],
    assistantMessageID: SessionMessage.ID.create(),
  } satisfies AcpAgent.StepInput
}

describe("AntigravityAcpPlugin", () => {
  itDisabled.effect("skips registration when antigravity_acp flag is disabled", () =>
    Effect.gen(function* () {
      const { io } = createFakeIO()
      yield* addPlugin(io)
      const acpAgents = yield* AcpAgent.Service
      expect(yield* acpAgents.get(AntigravityProvider.ID)).toBeUndefined()
    }),
  )

  it.effect("discovers models, streams updates, marks tool calls executed, and returns false", () =>
    Effect.gen(function* () {
      const { io, calls } = createFakeIO({
        onPrompt: async ({ params, update }) => {
          await update({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } },
          })
          await update({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-1",
              kind: "read",
              title: "Read README.md",
              status: "in_progress",
              locations: [{ path: "/tmp/README.md" }],
            },
          })
          await update({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-1",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "readme contents" } }],
            },
          })
          await update({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done!" } },
          })
          return { stopReason: "end_turn" }
        },
      })
      yield* addPlugin(io)
      yield* connectIntegration

      const models = yield* Model.Service
      yield* waitUntil(
        models.get(AntigravityProvider.ID, Model.ID.make("gemini-helium")).pipe(Effect.map((m) => m !== undefined)),
      )
      const model = yield* models.get(AntigravityProvider.ID, Model.ID.make("gemini-helium"))
      expect(model?.cost).toEqual([])
      expect(model?.variants.map((v) => String(v.id))).toEqual(["low", "medium", "high"])

      const bus = yield* Bus.Service
      const events: Array<{ type: string; data: unknown }> = []
      yield* bus.subscribe([SessionEvent.Tool.Called, SessionEvent.Step.Ended]).pipe(
        Stream.runForEach((evt) => Effect.sync(() => void events.push({ type: evt.type, data: evt.data }))),
        Effect.forkScoped({ startImmediately: true }),
      )

      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      expect(handler).toBeDefined()

      const { session, location } = yield* createSession
      const cont = yield* handler!.runStep(
        makeStepInput({
          session,
          directory: location.directory,
          modelID: "gemini-4-hydrogen",
          variant: "medium",
          agentID: "plan",
          messages: [{ id: "u1", type: "user", text: "Summarize README" } as unknown as SessionMessage.Info],
        }),
      )
      expect(cont).toBe(false)
      expect(calls.configOptions).toEqual([
        { sessionId: "agy-session-2", configId: "model", value: "gemini-4-hydrogen" },
        { sessionId: "agy-session-2", configId: "thought_level", value: "medium" },
      ])
      expect(calls.modes).toEqual([{ sessionId: "agy-session-2", modeId: "plan" }])
      const called = events.find((e) => e.type === SessionEvent.Tool.Called.type)
      expect((called?.data as { executed?: boolean } | undefined)?.executed).toBe(true)
      const ended = events.find((e) => e.type === SessionEvent.Step.Ended.type)
      expect((ended?.data as { finish?: string } | undefined)?.finish).toBe("stop")
    }),
  )

  it.effect("forwards permission prompts and handles allow outcome", () =>
    Effect.gen(function* () {
      const outcomes: unknown[] = []
      const { io } = createFakeIO({
        onPrompt: async ({ params, requestPermission }) => {
          const result = await requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "tc-perm",
              kind: "execute",
              title: "Run ls",
              status: "pending",
              locations: [{ path: "/tmp" }],
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          })
          outcomes.push(result)
          return { stopReason: "end_turn" }
        },
      })
      yield* addPlugin(io)
      yield* connectIntegration
      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      const { session, location } = yield* createSession
      yield* handler!.runStep(
        makeStepInput({
          session,
          directory: location.directory,
          messages: [{ id: "u1", type: "user", text: "List files" } as unknown as SessionMessage.Info],
        }),
      )
      expect(outcomes).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }])
    }),
  )

  itDeny.effect("forwards permission prompts and handles deny outcome", () =>
    Effect.gen(function* () {
      const outcomes: unknown[] = []
      const { io } = createFakeIO({
        onPrompt: async ({ params, requestPermission }) => {
          const result = await requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "tc-deny",
              kind: "execute",
              title: "Run rm",
              status: "pending",
              locations: [{ path: "/tmp" }],
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          })
          outcomes.push(result)
          return { stopReason: "end_turn" }
        },
      })
      yield* addPlugin(io)
      yield* connectIntegration
      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      const { session, location } = yield* createSession
      yield* handler!.runStep(
        makeStepInput({
          session,
          directory: location.directory,
          messages: [{ id: "u1", type: "user", text: "Delete file" } as unknown as SessionMessage.Info],
        }),
      )
      expect(outcomes).toEqual([{ outcome: { outcome: "selected", optionId: "deny" } }])
    }),
  )

  itPending.effect("sends session/cancel and cancels pending permissions on interruption", () =>
    Effect.gen(function* () {
      const permissionEntered = yield* Deferred.make<void>()
      const permissionOutcome = yield* Deferred.make<unknown>()
      pendingCallbacks.entered = () => {
        Effect.runSync(Deferred.succeed(permissionEntered, undefined))
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          pendingCallbacks.entered = undefined
        }),
      )
      const { io, calls } = createFakeIO({
        onPrompt: async ({ params, requestPermission, signal }) => {
          const result = await requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "tc-cancel",
              kind: "execute",
              title: "Run sleep",
              status: "pending",
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          })
          Effect.runSync(Deferred.succeed(permissionOutcome, result))
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
          return { stopReason: "cancelled" }
        },
      })
      yield* addPlugin(io)
      yield* connectIntegration
      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      const { session, location } = yield* createSession
      const fiber = yield* handler!
        .runStep(
          makeStepInput({
            session,
            directory: location.directory,
            messages: [{ id: "u1", type: "user", text: "Wait" } as unknown as SessionMessage.Info],
          }),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))

      yield* Deferred.await(permissionEntered)
      yield* Fiber.interrupt(fiber)
      expect(calls.cancels.length).toBeGreaterThanOrEqual(1)
      expect(yield* Deferred.await(permissionOutcome)).toEqual({ outcome: { outcome: "cancelled" } })
    }),
  )

  it.effect("resumes stored sessions with session/load and falls back to session/new on -32002", () =>
    Effect.gen(function* () {
      const { io: firstIO } = createFakeIO()
      const { session, location } = yield* createSession
      const registry1 = yield* addPlugin(firstIO)
      yield* connectIntegration
      const acpAgents = yield* AcpAgent.Service
      const handler1 = yield* acpAgents.get(AntigravityProvider.ID)
      yield* handler1!.runStep(
        makeStepInput({
          session,
          directory: location.directory,
          messages: [{ id: "u1", type: "user", text: "First turn" } as unknown as SessionMessage.Info],
        }),
      )
      yield* Effect.promise(() => registry1.close())

      const host = yield* PluginHost.make(yield* Plugin.Service, ID)
      const { io: resumeIO, calls: resumeCalls } = createFakeIO()
      const registry2 = AntigravitySessions.registry()
      yield* Effect.addFinalizer(() => Effect.promise(() => registry2.close()))
      const sessions2 = yield* registry2.attach({ io: resumeIO, storage: host.storage })
      const stored = yield* sessions2.read(session.id)
      expect(stored?.acpSessionID).toBeTruthy()
      const firstSessionID = stored!.acpSessionID
      const resumed = yield* sessions2.acquire({
        sessionID: session.id,
        executable: "/usr/local/bin/agy",
        cwd: location.directory,
        mcpServers: () => [],
      })
      expect(resumeCalls.loadSession).toEqual([firstSessionID])
      expect(resumeCalls.newSession).toBe(0)
      expect(resumed.recreated).toBe(false)
      yield* Effect.promise(() => registry2.close())

      const { io: staleIO, calls: staleCalls } = createFakeIO({ notFoundOnLoad: true })
      const registry3 = AntigravitySessions.registry()
      yield* Effect.addFinalizer(() => Effect.promise(() => registry3.close()))
      const sessions3 = yield* registry3.attach({ io: staleIO, storage: host.storage })
      const recreated = yield* sessions3.acquire({
        sessionID: session.id,
        executable: "/usr/local/bin/agy",
        cwd: location.directory,
        mcpServers: () => [],
      })
      expect(staleCalls.loadSession).toEqual([firstSessionID])
      expect(staleCalls.newSession).toBe(1)
      expect(recreated.recreated).toBe(true)
    }),
  )

  it.effect("closes live session and clears stored cursor on session.deleted", () =>
    Effect.gen(function* () {
      const { io, calls } = createFakeIO()
      const registry = yield* addPlugin(io)
      yield* connectIntegration
      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      const { session, location } = yield* createSession
      yield* handler!.runStep(
        makeStepInput({
          session,
          directory: location.directory,
          messages: [{ id: "u1", type: "user", text: "Hello" } as unknown as SessionMessage.Info],
        }),
      )
      const closesBefore = calls.closes
      const sessions = yield* Session.Service
      yield* sessions.remove(session.id)
      yield* waitUntil(Effect.sync(() => calls.closes > closesBefore))
      const host = yield* PluginHost.make(yield* Plugin.Service, ID)
      const attached = yield* registry.attach({ io, storage: host.storage })
      yield* waitUntil(attached.read(session.id).pipe(Effect.map((stored) => stored === undefined)))
      expect(yield* attached.read(session.id)).toBeUndefined()
    }),
  )

  itNpmSpy.effect("resolves primary ACP models without npm install and skips non-primary/fallback", () =>
    Effect.gen(function* () {
      npmAddCalls.length = 0
      const { io } = createFakeIO()
      yield* addPlugin(io)
      yield* connectIntegration

      const models = yield* Model.Service
      yield* waitUntil(
        models.get(AntigravityProvider.ID, Model.ID.make("gemini-helium")).pipe(Effect.map((m) => m !== undefined)),
      )
      const registered = yield* models.get(AntigravityProvider.ID, Model.ID.make("gemini-helium"))
      expect(registered?.package).toBe("")

      const resolver = yield* ModelResolver.Service
      expect(yield* resolver.fallback()).toBeUndefined()

      const runnerModels = yield* SessionRunnerModel.Service
      const { session } = yield* createSession
      const primaryRef = Model.Ref.make({
        providerID: AntigravityProvider.ID,
        id: Model.ID.make("gemini-helium"),
        variant: Model.VariantID.make("medium"),
      })
      const resolved = yield* runnerModels.resolve(
        { ...session, model: primaryRef },
        () => models.available(),
        { kind: "primary", agent: Agent.ID.make("build") },
      )
      expect(resolved.ref).toEqual(primaryRef)
      expect(resolved.cost).toEqual([])
      expect(resolved.credentialID).toBeDefined()
      expect(resolved.model.api.name).toBe("acp")

      const badVariant = yield* runnerModels
        .resolve(
          {
            ...session,
            model: Model.Ref.make({
              providerID: AntigravityProvider.ID,
              id: Model.ID.make("gemini-helium"),
              variant: Model.VariantID.make("nonexistent"),
            }),
          },
          () => models.available(),
          { kind: "primary", agent: Agent.ID.make("build") },
        )
        .pipe(Effect.flip)
      expect(badVariant._tag).toBe("SessionRunnerModel.VariantUnavailableError")

      const titleError = yield* runnerModels
        .resolve({ ...session, model: primaryRef }, () => models.available(), {
          kind: "title",
          agent: Agent.ID.make("title"),
        })
        .pipe(Effect.flip)
      expect(titleError._tag).toBe("SessionRunnerModel.UnsupportedPackageError")
      expect(npmAddCalls).toEqual([])
    }),
  )

  itDeny.effect("registers internal opencode MCP bridge on HTTP-capable agy and avoids duplicate permission prompts", () =>
    Effect.gen(function* () {
      const outcomes: unknown[] = []
      const { io, calls } = createFakeIO({
        mcpHttp: true,
        onPrompt: async ({ params, update, requestPermission }) => {
          const mcpRaw = {
            ServerName: "opencode",
            ToolName: "subagent",
            Arguments: { prompt: "help" },
          }
          await update({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-mcp",
              kind: "other",
              title: "call_mcp_tool",
              status: "in_progress",
              rawInput: mcpRaw,
            },
          })
          const result = await requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: "tc-mcp",
              kind: "other",
              title: "call_mcp_tool",
              status: "pending",
              rawInput: mcpRaw,
            },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          })
          outcomes.push(result)
          await update({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-mcp",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: "done" } }],
            },
          })
          return { stopReason: "end_turn" }
        },
      })
      const registry = yield* addPlugin(io)
      yield* connectIntegration
      const bus = yield* Bus.Service
      const toolCalls: Array<{ name?: string }> = []
      yield* bus.subscribe([SessionEvent.Tool.Input.Started]).pipe(
        Stream.runForEach((evt) => Effect.sync(() => void toolCalls.push(evt.data as { name?: string }))),
        Effect.forkScoped({ startImmediately: true }),
      )

      const acpAgents = yield* AcpAgent.Service
      const handler = yield* acpAgents.get(AntigravityProvider.ID)
      const { session, location } = yield* createSession
      const toolsSnapshot = {
        definitions: [{ type: "tool", name: "subagent", description: "Launch subagent", inputSchema: { type: "object" } }],
        execute: () => Effect.succeed({ content: [{ type: "text" as const, text: "ok" }] }),
      } as unknown as NonNullable<AcpAgent.StepInput["tools"]>

      yield* handler!.runStep({
        ...makeStepInput({
          session,
          directory: location.directory,
          messages: [{ id: "u1", type: "user", text: "Use subagent" } as unknown as SessionMessage.Info],
        }),
        tools: toolsSnapshot,
      })

      const sessionMcp = calls.mcpServers[calls.mcpServers.length - 1] as Array<{
        type?: string
        name?: string
        url?: string
        headers?: Array<{ name: string; value: string }>
      }>
      const opencodeServer = sessionMcp.find((server) => server.name === "opencode")
      expect(opencodeServer?.type).toBe("http")
      expect(opencodeServer?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
      expect(opencodeServer?.headers?.[0]?.name).toBe("Authorization")
      // Even under itDeny (outer permission layer blocks everything), internal opencode MCP calls pass straight to snapshot.execute.
      expect(outcomes).toEqual([{ outcome: { outcome: "selected", optionId: "allow" } }])
      expect(toolCalls.some((call) => call.name === "opencode.subagent")).toBe(true)

      const firstPromptText = calls.prompts[0]!.prompt
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n")
      expect(firstPromptText).toContain("<opencode_instructions>")
      expect(firstPromptText).toContain("- subagent:")

      yield* handler!.runStep({
        ...makeStepInput({
          session,
          directory: location.directory,
          messages: [
            { id: "u1", type: "user", text: "Use subagent" } as unknown as SessionMessage.Info,
            { id: "a1", type: "assistant", content: [{ type: "text", text: "done" }] } as unknown as SessionMessage.Info,
            { id: "u2", type: "user", text: "Follow up" } as unknown as SessionMessage.Info,
          ],
        }),
        tools: toolsSnapshot,
      })

      const secondPromptText = calls.prompts[1]!.prompt
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n")
      expect(secondPromptText).not.toContain("<opencode_instructions>")
      expect(secondPromptText).toContain("Follow up")

      const sessions = yield* Session.Service
      yield* sessions.remove(session.id)
      yield* waitUntil(
        Effect.promise(() =>
          fetch(opencodeServer!.url!, { method: "POST", body: "{}" })
            .then(() => false)
            .catch(() => true),
        ),
      )
      yield* Effect.promise(() => registry.close())
    }),
  )
})
