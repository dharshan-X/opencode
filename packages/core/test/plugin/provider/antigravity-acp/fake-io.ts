import { agent, client, RequestError, type ClientConnection, type NewSessionResponse, type PromptRequest, type PromptResponse, type RequestPermissionRequest, type SessionNotification } from "@agentclientprotocol/sdk"
import type { AntigravityIO } from "@opencode/core/plugin/provider/antigravity-acp/io"

export interface FakeAgentBehavior {
  readonly executable?: string | undefined
  readonly stamp?: string | undefined
  readonly stderr?: string
  readonly loadSession?: boolean
  readonly mcpHttp?: boolean
  readonly authRequired?: boolean
  readonly notFoundOnLoad?: boolean
  readonly sessionResponse?: (sessionId: string) => NewSessionResponse
  readonly onSetConfigOption?: (params: { sessionId: string; configId: string; value: string }) => void
  readonly onSetMode?: (params: { sessionId: string; modeId: string }) => void
  readonly onSetModel?: (params: { sessionId: string; modelId: string }) => void
  readonly onCancel?: (params: { sessionId: string }) => void
  readonly onPrompt?: (input: {
    readonly params: PromptRequest
    readonly update: (notification: SessionNotification) => Promise<void>
    readonly requestPermission: (request: RequestPermissionRequest) => Promise<unknown>
    readonly signal: AbortSignal
  }) => Promise<PromptResponse>
}

export function createFakeIO(behavior: FakeAgentBehavior = {}) {
  const calls = {
    initialize: 0,
    newSession: 0,
    loadSession: [] as string[],
    prompts: [] as PromptRequest[],
    configOptions: [] as Array<{ sessionId: string; configId: string; value: string }>,
    modes: [] as Array<{ sessionId: string; modeId: string }>,
    models: [] as Array<{ sessionId: string; modelId: string }>,
    cancels: [] as string[],
    closes: 0,
    mcpServers: [] as unknown[],
  }
  let nextID = 1

  const io: AntigravityIO.Interface = {
    which: () => ("executable" in behavior ? behavior.executable : "/usr/local/bin/agy"),
    stamp: async () => behavior.stamp ?? "fake-stamp-1",
    env: () => ({}),
    open: async (options) => {
      const app = agent({ name: "Antigravity ACP Server" })
      app.onRequest("initialize", async () => {
        calls.initialize++
        return {
          protocolVersion: 1,
          agentInfo: { name: "Antigravity ACP Server", version: "1.0.0" },
          agentCapabilities: {
            loadSession: behavior.loadSession ?? true,
            mcpCapabilities: { http: behavior.mcpHttp ?? false, sse: false },
          },
        }
      })
      app.onRequest("session/new", async (ctx) => {
        calls.newSession++
        calls.mcpServers.push(ctx.params.mcpServers ?? [])
        if (behavior.authRequired) {
          throw new RequestError(-32000, "Authentication required")
        }
        const sessionId = `agy-session-${nextID++}`
        return behavior.sessionResponse?.(sessionId) ?? defaultSessionResponse(sessionId)
      })
      app.onRequest("session/load", async (ctx) => {
        calls.loadSession.push(ctx.params.sessionId)
        calls.mcpServers.push(ctx.params.mcpServers ?? [])
        if (behavior.notFoundOnLoad) {
          throw new RequestError(-32002, `Session not found: ${ctx.params.sessionId}`)
        }
        const base = behavior.sessionResponse?.(ctx.params.sessionId) ?? defaultSessionResponse(ctx.params.sessionId)
        return { modes: base.modes, configOptions: base.configOptions }
      })
      app.onRequest("session/set_config_option", async (ctx) => {
        const entry = {
          sessionId: ctx.params.sessionId,
          configId: ctx.params.configId,
          value: String(ctx.params.value),
        }
        calls.configOptions.push(entry)
        behavior.onSetConfigOption?.(entry)
        return { configOptions: defaultSessionResponse(ctx.params.sessionId).configOptions ?? [] }
      })
      app.onRequest("session/set_mode", async (ctx) => {
        const entry = { sessionId: ctx.params.sessionId, modeId: ctx.params.modeId }
        calls.modes.push(entry)
        behavior.onSetMode?.(entry)
        return {}
      })
      app.onRequest(
        "session/set_model",
        (params) => params as { sessionId: string; modelId: string },
        async (ctx) => {
          const entry = { sessionId: ctx.params.sessionId, modelId: ctx.params.modelId }
          calls.models.push(entry)
          behavior.onSetModel?.(entry)
          return {}
        },
      )
      app.onNotification("session/cancel", async (ctx) => {
        calls.cancels.push(ctx.params.sessionId)
        behavior.onCancel?.(ctx.params)
      })
      app.onRequest("session/prompt", async (ctx) => {
        calls.prompts.push(ctx.params)
        if (behavior.authRequired) {
          throw new RequestError(-32000, "Authentication required")
        }
        if (behavior.onPrompt) {
          return behavior.onPrompt({
            params: ctx.params,
            update: (notification) => ctx.client.notify("session/update", notification),
            requestPermission: (request) => ctx.client.request("session/request_permission", request),
            signal: ctx.signal,
          })
        }
        await ctx.client.notify("session/update", {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello from fake agy" },
          },
        })
        return { stopReason: "end_turn" }
      })

      const connection: ClientConnection = client({ name: "opencode" })
        .onNotification("session/update", async (ctx) => {
          await options.handlers.onUpdate(ctx.params)
        })
        .onRequest("session/request_permission", async (ctx) => options.handlers.onPermission(ctx.params))
        .connect(app)

      let closed = false
      const exited = new Promise<number | NodeJS.Signals | null>((resolve) => {
        connection.closed.then(() => resolve(0))
      })
      return {
        connection,
        stderr: () => behavior.stderr ?? "",
        exited,
        close: async () => {
          if (closed) return
          closed = true
          calls.closes++
          await Promise.resolve(connection.close()).catch(() => undefined)
        },
      }
    },
  }

  return { io, calls }
}

export function defaultSessionResponse(sessionId: string): NewSessionResponse {
  return {
    sessionId,
    modes: {
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "accept-edits", name: "Accept edits" },
        { id: "plan", name: "Plan" },
      ],
    },
    configOptions: [
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "gemini-helium",
        options: [
          { value: "gemini-helium", name: "Gemini Helium" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      },
      {
        type: "select",
        id: "thought_level",
        name: "Thinking level",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  }
}
