import { AntigravityTranslate } from "@opencode/core/plugin/provider/antigravity-acp/translate"
import type { SessionMessage } from "@opencode/core/session/message"
import { describe, expect, test } from "bun:test"

describe("AntigravityTranslate", () => {
  test("maps ACP stop reasons and agent modes", () => {
    expect(AntigravityTranslate.mapStopReason("end_turn")).toBe("stop")
    expect(AntigravityTranslate.mapStopReason("max_tokens")).toBe("length")
    expect(AntigravityTranslate.mapStopReason("refusal")).toBe("content-filter")
    expect(AntigravityTranslate.mapStopReason("cancelled")).toBe("stop")
    expect(AntigravityTranslate.modeForAgent("plan")).toBe("plan")
    expect(AntigravityTranslate.modeForAgent("build")).toBe("default")
  })

  test("picks allow_once/reject_once options and falls back to cancelled", () => {
    const options = [
      { optionId: "always", name: "Always", kind: "allow_always" as const },
      { optionId: "once", name: "Once", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ]
    expect(AntigravityTranslate.pickPermissionOption(options, "allow")).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    })
    expect(AntigravityTranslate.pickPermissionOption(options, "reject")).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    })
    expect(AntigravityTranslate.pickPermissionOption([], "allow")).toEqual({
      outcome: { outcome: "cancelled" },
    })
  })

  test("builds incremental prompts and replays history when session is recreated", () => {
    const messages = [
      { id: "m1", type: "user", text: "first question" },
      { id: "m2", type: "assistant", content: [{ type: "text", text: "first answer" }] },
      {
        id: "m3",
        type: "user",
        text: "second question",
        files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" }, name: "shot.png" }],
      },
    ] as unknown as SessionMessage.Info[]

    const incremental = AntigravityTranslate.promptBlocks(messages, "m2", false)
    expect(incremental.latestMessageID).toBe("m3")
    expect(incremental.blocks).toEqual([
      { type: "text", text: "second question" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ])

    const replayed = AntigravityTranslate.promptBlocks(messages, undefined, true)
    expect(replayed.latestMessageID).toBe("m3")
    expect(replayed.blocks[0]).toEqual({
      type: "text",
      text: "Prior conversation:\nUser: first question\n\nAssistant: first answer\n\nLatest request:",
    })
    expect(replayed.blocks[1]).toEqual({ type: "text", text: "second question" })

    const withHost = AntigravityTranslate.promptBlocks(messages, "m2", false, "<opencode_instructions>hi</opencode_instructions>")
    expect(withHost.blocks[0]).toEqual({ type: "text", text: "<opencode_instructions>hi</opencode_instructions>" })
    expect(withHost.blocks[1]).toEqual({ type: "text", text: "second question" })

    const replayedWithHost = AntigravityTranslate.promptBlocks(
      messages,
      undefined,
      true,
      "<opencode_instructions>hi</opencode_instructions>",
    )
    expect(replayedWithHost.blocks[0]).toEqual({ type: "text", text: "<opencode_instructions>hi</opencode_instructions>" })
    expect(replayedWithHost.blocks[1]).toEqual({
      type: "text",
      text: "Prior conversation:\nUser: first question\n\nAssistant: first answer\n\nLatest request:",
    })

    const empty = AntigravityTranslate.promptBlocks(
      [{ id: "m2", type: "assistant", content: [{ type: "text", text: "only assistant" }] }] as unknown as SessionMessage.Info[],
      undefined,
      false,
      "<opencode_instructions>hi</opencode_instructions>",
    )
    expect(empty.blocks).toEqual([])
  })

  test("forwards connected stdio MCP servers and gates HTTP on capability", () => {
    const servers = [
      {
        name: "local-mcp",
        config: { type: "local", command: ["node", "server.js"], environment: { FOO: "bar" } },
      },
      {
        name: "remote-mcp",
        config: { type: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
      },
    ] as unknown as AntigravityTranslate.ConnectedMcpConfig[]

    expect(AntigravityTranslate.mcpServers(servers, { mcpCapabilities: { http: false } })).toEqual([
      { name: "local-mcp", command: "node", args: ["server.js"], env: [{ name: "FOO", value: "bar" }] },
    ])
    expect(AntigravityTranslate.mcpServers(servers, { mcpCapabilities: { http: true } })).toEqual([
      { name: "local-mcp", command: "node", args: ["server.js"], env: [{ name: "FOO", value: "bar" }] },
      {
        type: "http",
        name: "remote-mcp",
        url: "https://example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer x" }],
      },
    ])
  })

  test("unwraps quoted MCP keys and extracts MCP server/tool identity", () => {
    const raw = {
      ServerName: "opencode",
      ToolName: "subagent",
      Arguments: { prompt: "check", '"mAP50-95"': { '"inner@key"': 1 } },
    }
    expect(AntigravityTranslate.resolveMcpIdentity(raw, "call_mcp_tool")).toEqual({
      server: "opencode",
      tool: "subagent",
      args: { prompt: "check", "mAP50-95": { "inner@key": 1 } },
    })
    expect(AntigravityTranslate.isInternalMcpCall("opencode", raw, "call_mcp_tool")).toBe(true)
    expect(AntigravityTranslate.isInternalMcpCall("opencode", undefined, "Running mcp_opencode_question")).toBe(true)
    expect(AntigravityTranslate.isInternalMcpCall("opencode", undefined, "Running mcp_other_search")).toBe(false)
    expect(AntigravityTranslate.toolName("other", "call_mcp_tool", raw)).toBe("opencode.subagent")
    expect(AntigravityTranslate.toolInputRecord("call_mcp_tool", raw, undefined)).toEqual({
      prompt: "check",
      "mAP50-95": { "inner@key": 1 },
      title: "call_mcp_tool",
    })
  })
})
