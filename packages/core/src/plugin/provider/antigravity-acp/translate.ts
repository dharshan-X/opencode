export * as AntigravityTranslate from "./translate.js"

import type {
  AgentCapabilities,
  ContentBlock,
  McpServer,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
  StopReason,
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from "@agentclientprotocol/sdk"
import type { StreamEvent } from "@opencode/ai/effect"
import type { ServerConfig } from "@opencode/schema/mcp"
import type { Permission } from "../../../permission.js"
import type { SessionMessage } from "../../../session/message.js"
import type { Tool } from "../../../tool.js"
import { isRecord } from "@opencode/util/record"

export function mapStopReason(reason: StopReason): Extract<StreamEvent, { type: "finish" }>["reason"] {
  if (reason === "max_tokens") return "length"
  if (reason === "refusal") return "content-filter"
  return "stop"
}

export function mapToolAction(kind: ToolKind | null | undefined): string {
  if (kind === "read" || kind === "search") return "read"
  if (kind === "edit" || kind === "delete" || kind === "move") return "edit"
  if (kind === "execute") return "shell"
  if (kind === "fetch") return "webfetch"
  return "agy"
}

export function toolResources(locations: readonly ToolCallLocation[] | null | undefined, title: string | null | undefined): string[] {
  const paths = (locations ?? []).map((loc) => loc.path).filter((value) => value.length > 0)
  if (paths.length > 0) return paths
  return title ? [title] : ["*"]
}

/**
 * Antigravity `call_mcp_tool` sometimes wraps non-identifier JSON keys in literal double quotes
 * (e.g. `"\"mAP50-95\""` -> `"mAP50-95"`, cf. t3code#66499).
 */
export function unwrapQuotedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapQuotedKeys)
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    const clean =
      key.length >= 2 && key.startsWith('"') && key.endsWith('"') ? key.slice(1, -1) : key
    if (clean in out && clean !== key) continue
    out[clean] = unwrapQuotedKeys(entry)
  }
  return out
}

export function resolveMcpIdentity(
  rawInput: unknown,
  title: string | null | undefined,
): { readonly server: string; readonly tool: string; readonly args?: unknown } | undefined {
  if (isRecord(rawInput) && typeof rawInput.ServerName === "string" && typeof rawInput.ToolName === "string") {
    return {
      server: rawInput.ServerName,
      tool: rawInput.ToolName,
      ...(rawInput.Arguments === undefined ? {} : { args: unwrapQuotedKeys(rawInput.Arguments) }),
    }
  }
  if (!title) return undefined
  const prefixed = /\bmcp_([a-zA-Z0-9-]+)_([a-zA-Z0-9_-]+)/.exec(title)
  if (prefixed) return { server: prefixed[1]!, tool: prefixed[2]! }
  return undefined
}

export function isInternalMcpCall(
  serverName: string,
  rawInput: unknown,
  title: string | null | undefined,
): boolean {
  return resolveMcpIdentity(rawInput, title)?.server === serverName
}

export function toolName(
  kind: ToolKind | null | undefined,
  title: string | null | undefined,
  rawInput?: unknown,
): string {
  const mcp = resolveMcpIdentity(rawInput, title)
  if (mcp) return `${mcp.server}.${mcp.tool}`
  if (kind) return `agy.${kind}`
  if (title) return "agy.tool"
  return "agy.tool"
}

export function toolInputRecord(
  title: string | null | undefined,
  rawInput: unknown,
  locations: readonly ToolCallLocation[] | null | undefined,
): Record<string, unknown> {
  const mcp = resolveMcpIdentity(rawInput, title)
  const source = mcp?.args !== undefined ? mcp.args : rawInput
  const base: Record<string, unknown> = isRecord(source)
    ? { ...source }
    : source === undefined
      ? {}
      : { input: source }
  if (title && base.title === undefined) base.title = title
  if (locations && locations.length > 0 && base.locations === undefined) base.locations = locations
  return base
}

export function toolMetadata(
  status: string | null | undefined,
  title: string | null | undefined,
  content: readonly ToolCallContent[] | null | undefined,
): Tool.Metadata {
  const metadata: Record<string, unknown> = {}
  if (status) metadata.status = status
  if (title) metadata.title = title
  const text = extractToolText(content)
  if (text) metadata.output = text
  const diff = content?.find((item): item is Extract<ToolCallContent, { type: "diff" }> => item.type === "diff")
  if (diff) {
    metadata.diff = {
      path: diff.path,
      oldText: diff.oldText ?? "",
      newText: diff.newText,
    }
  }
  return metadata
}

export function extractToolText(content: readonly ToolCallContent[] | null | undefined): string {
  if (!content || content.length === 0) return ""
  return content
    .flatMap((item) => {
      if (item.type === "content" && item.content.type === "text") return [item.content.text]
      if (item.type === "diff") return [`Updated ${item.path}`]
      return []
    })
    .join("\n")
}

export function extractChunkText(block: ContentBlock): string {
  if (block.type === "text") return block.text
  if (block.type === "resource_link") return `[${block.name}](${block.uri})`
  return ""
}

export function permissionInput(
  request: RequestPermissionRequest,
  context: {
    readonly sessionID: Permission.AssertInput["sessionID"]
    readonly agent: Permission.AssertInput["agent"]
    readonly assistantMessageID: NonNullable<Permission.AssertInput["source"]>["messageID"]
  },
): Permission.AssertInput {
  return {
    sessionID: context.sessionID,
    agent: context.agent,
    action: mapToolAction(request.toolCall.kind),
    resources: toolResources(request.toolCall.locations, request.toolCall.title),
    metadata: {
      source: "antigravity-acp",
      title: request.toolCall.title ?? undefined,
      kind: request.toolCall.kind ?? undefined,
      rawInput: request.toolCall.rawInput,
    },
    source: {
      type: "tool",
      messageID: context.assistantMessageID,
      id: request.toolCall.toolCallId,
    },
  }
}

export function pickPermissionOption(
  options: readonly PermissionOption[],
  decision: "allow" | "reject",
): RequestPermissionResponse {
  const preferred =
    decision === "allow"
      ? (options.find((opt) => opt.kind === "allow_once") ??
        options.find((opt) => opt.kind === "allow_always"))
      : (options.find((opt) => opt.kind === "reject_once") ??
        options.find((opt) => opt.kind === "reject_always"))
  if (!preferred) return { outcome: { outcome: "cancelled" } }
  return { outcome: { outcome: "selected", optionId: preferred.optionId } }
}

export function cancelledPermission(): RequestPermissionResponse {
  return { outcome: { outcome: "cancelled" } }
}

export function promptBlocks(
  messages: ReadonlyArray<SessionMessage.Info>,
  lastMessageID: string | undefined,
  includeHistory: boolean,
  hostInstructions?: string,
): { readonly blocks: ContentBlock[]; readonly latestMessageID?: string } {
  const startIndex =
    includeHistory || !lastMessageID ? 0 : messages.findIndex((msg) => msg.id === lastMessageID) + 1
  const slice = startIndex > 0 ? messages.slice(startIndex) : messages
  const pendingUsers = slice.filter((msg): msg is SessionMessage.User => msg.type === "user")
  const latestMessageID = slice[slice.length - 1]?.id ?? lastMessageID
  const prepend = (blocks: ContentBlock[]): ContentBlock[] =>
    hostInstructions && blocks.length > 0 ? [{ type: "text", text: hostInstructions }, ...blocks] : blocks
  if (includeHistory && messages.length > 0 && pendingUsers.length < messages.length) {
    const prior = slice
      .slice(0, Math.max(0, slice.length - 1))
      .flatMap((msg) => {
        if (msg.type === "user") return [`User: ${msg.text}`]
        if (msg.type === "assistant") {
          const text = msg.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("")
          return text ? [`Assistant: ${text}`] : []
        }
        return []
      })
      .join("\n\n")
    const latest = pendingUsers[pendingUsers.length - 1]
    const blocks: ContentBlock[] = []
    if (prior) blocks.push({ type: "text", text: `Prior conversation:\n${prior}\n\nLatest request:` })
    if (latest) blocks.push(...userBlocks(latest))
    return { blocks: prepend(blocks), latestMessageID }
  }
  const blocks = pendingUsers.flatMap(userBlocks)
  return { blocks: prepend(blocks), latestMessageID }
}

function userBlocks(message: SessionMessage.User): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (message.text.trim()) blocks.push({ type: "text", text: message.text })
  for (const file of message.files ?? []) {
    if (file.mime.startsWith("image/") && file.data.length > 0) {
      blocks.push({ type: "image", mimeType: file.mime, data: file.data })
      continue
    }
    if (file.source.type === "uri") {
      blocks.push({
        type: "resource_link",
        name: file.name ?? file.source.uri,
        uri: file.source.uri,
        mimeType: file.mime,
      })
    }
  }
  return blocks
}

export interface ConnectedMcpConfig {
  readonly name: string
  readonly config: ServerConfig
}

export function mcpServers(
  servers: readonly ConnectedMcpConfig[],
  capabilities: AgentCapabilities | undefined,
): McpServer[] {
  const allowHttp = capabilities?.mcpCapabilities?.http === true
  return servers.flatMap((server): McpServer[] => {
    if (server.config.type === "local") {
      const [command, ...args] = server.config.command
      if (!command) return []
      const env = Object.entries(server.config.environment ?? {}).map(([name, value]) => ({ name, value }))
      return [{ name: server.name, command, args, env }]
    }
    if (allowHttp && server.config.type === "remote") {
      const headers = Object.entries(server.config.headers ?? {}).map(([name, value]) => ({ name, value }))
      return [{ type: "http", name: server.name, url: server.config.url, headers }]
    }
    return []
  })
}

export type ModeTarget = "plan" | "default"

export function modeForAgent(agentID: string): ModeTarget {
  return agentID === "plan" ? "plan" : "default"
}
