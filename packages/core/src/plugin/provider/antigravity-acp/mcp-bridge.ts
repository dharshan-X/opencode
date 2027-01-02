export * as AntigravityMcpBridge from "./mcp-bridge.js"

import type { McpServer } from "@agentclientprotocol/sdk"
import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/server"
import type { ToolDefinition } from "@opencode/ai/effect"
import type { Effect } from "effect"
import { randomBytes, timingSafeEqual } from "node:crypto"
import type { Agent } from "../../../agent.js"
import type { SessionMessage } from "../../../session/message.js"
import type { SessionSchema } from "../../../session/schema.js"
import { Tool } from "../../../tool.js"
import { AntigravityTranslate } from "./translate.js"

/** Stable server name so `agy` keeps approval rules and tool identity across restarts (cf. t3code#69390). */
export const SERVER_NAME = "opencode"

/** Trim tool descriptions so serialized schemas stay well under `agy`'s eager registration budget (cf. t3code#38123). */
export const MAX_DESCRIPTION_BYTES = 600

/**
 * OpenCode-native app tools exposed to `agy acp` alongside `agy`'s own built-in file/shell tools.
 * File, edit, patch, glob, grep, shell, cd, and Code Mode `execute` are intentionally omitted.
 */
export const ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "subagent",
  "question",
  "skill",
  "todowrite",
  "websearch",
  "handoff",
  "cancel",
  "opencode_artifact_create",
  "opencode_artifact_read",
  "opencode_artifact_update",
  "opencode_artifact_delete",
  "opencode_session_search",
  "opencode_session_read",
  "opencode_session_create",
  "opencode_session_prompt",
  "opencode_session_interrupt",
  "generate_image",
  "generate_video",
  "automation_create",
  "automation_update",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_delete",
])

export interface TurnBinding {
  readonly sessionID: SessionSchema.ID
  readonly agent: Agent.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly snapshot: Tool.Snapshot
  readonly run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
}

export interface Bridge {
  readonly url: string
  readonly token: string
  readonly serverConfig: () => Extract<McpServer, { type: "http" }>
  readonly bind: (turn: TurnBinding | undefined) => void
  readonly close: () => Promise<void>
}

export function compactDescription(text: string | undefined): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, " ").trim()
  if (!collapsed) return undefined
  if (Buffer.byteLength(collapsed, "utf8") <= MAX_DESCRIPTION_BYTES) return collapsed
  const sliced = Buffer.from(collapsed, "utf8").subarray(0, MAX_DESCRIPTION_BYTES - 3).toString("utf8")
  const safe = sliced.replace(/\uFFFD+$/, "")
  const boundary = safe.lastIndexOf(" ")
  const prefix = boundary > MAX_DESCRIPTION_BYTES / 2 ? safe.slice(0, boundary) : safe
  return `${prefix.trimEnd()}...`
}

export function mcpToolsFromDefinitions(definitions: readonly ToolDefinition[]): McpTool[] {
  return definitions
    .filter((def) => ALLOWED_TOOLS.has(def.name))
    .map((def) => ({
      name: def.name,
      ...(def.description === undefined ? {} : { description: compactDescription(def.description) }),
      inputSchema: def.inputSchema as McpTool["inputSchema"],
    }))
}

export function toMcpResult(result: Tool.NormalizedResult): CallToolResult {
  const content: CallToolResult["content"] = []
  for (const item of result.content) {
    if (item.type === "text") {
      content.push({ type: "text", text: item.text })
      continue
    }
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(item.uri)
    if (match && item.mime.startsWith("image/")) {
      content.push({ type: "image", mimeType: match[1]!, data: match[2]! })
      continue
    }
    content.push({ type: "text", text: item.name ? `[file: ${item.name} (${item.mime})]` : `[file: ${item.mime}]` })
  }
  if (content.length === 0) content.push({ type: "text", text: "ok" })
  return { content }
}

export async function start(initialDefinitions: readonly ToolDefinition[] = []): Promise<Bridge> {
  // Loaded on first ACP session with HTTP MCP support so OpenCode startup stays fast.
  const { Server, createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames } = await import(
    "@modelcontextprotocol/server"
  )
  const token = randomBytes(24).toString("base64url")
  const expectedHeader = Buffer.from(`Bearer ${token}`, "utf8")
  const allowedHosts = localhostAllowedHostnames()

  let activeTurn: TurnBinding | undefined
  let cachedDefinitions: readonly ToolDefinition[] = initialDefinitions

  const handler = createMcpHandler(() => {
    const server = new Server({ name: SERVER_NAME, version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({
      tools: mcpToolsFromDefinitions(activeTurn?.snapshot.definitions ?? cachedDefinitions),
    }))
    server.setRequestHandler("tools/call", async (request): Promise<CallToolResult> => {
      const name = request.params.name
      if (!ALLOWED_TOOLS.has(name)) {
        return errorResult(`Tool "${name}" is not exposed by the OpenCode ACP bridge.`)
      }
      const turn = activeTurn
      if (!turn) {
        return errorResult("No active OpenCode turn is bound to receive this tool call.")
      }
      if (!turn.snapshot.definitions.some((def) => def.name === name)) {
        return errorResult(`Tool "${name}" is not available for agent "${turn.agent}".`)
      }
      const input = AntigravityTranslate.unwrapQuotedKeys(request.params.arguments ?? {})
      try {
        const result = await turn.run(
          turn.snapshot.execute({
            sessionID: turn.sessionID,
            agent: turn.agent,
            messageID: turn.assistantMessageID,
            call: {
              type: "tool-call",
              id: Tool.CallID.make(`acp_mcp_${randomBytes(8).toString("hex")}`),
              name,
              input,
            },
          }),
        )
        return toMcpResult(result)
      } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error))
      }
    })
    return server
  })

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const rejected = hostHeaderValidationResponse(request, allowedHosts)
      if (rejected) return rejected
      if (!matchesBearer(request.headers.get("authorization"), expectedHeader)) {
        return new Response("Unauthorized", { status: 401 })
      }
      return handler.fetch(request)
    },
  })

  const url = `http://127.0.0.1:${server.port}/mcp`
  let closed = false

  return {
    url,
    token,
    serverConfig: () => ({
      type: "http",
      name: SERVER_NAME,
      url,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    }),
    bind: (turn) => {
      activeTurn = turn
      if (turn) cachedDefinitions = turn.snapshot.definitions
    },
    close: async () => {
      if (closed) return
      closed = true
      activeTurn = undefined
      await server.stop(true)
    },
  }
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true }
}

function matchesBearer(header: string | null, expected: Buffer): boolean {
  if (!header) return false
  const actual = Buffer.from(header, "utf8")
  if (actual.length !== expected.length) return false
  return timingSafeEqual(actual, expected)
}
