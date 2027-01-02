import { AntigravityMcpBridge } from "@opencode/core/plugin/provider/antigravity-acp/mcp-bridge"
import type { Agent } from "@opencode/core/agent"
import type { SessionMessage } from "@opencode/core/session/message"
import type { SessionSchema } from "@opencode/core/session/schema"
import type { Tool } from "@opencode/core/tool"
import type { ToolDefinition } from "@opencode/ai/effect"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"

const makeDef = (name: string, description: string, inputSchema: Record<string, unknown> = { type: "object" }): ToolDefinition =>
  ({
    type: "tool",
    name,
    description,
    inputSchema,
  }) as ToolDefinition

const postMcp = async (url: string, token: string | undefined, body: unknown) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  return {
    status: response.status,
    json: async () => {
      const text = await response.text()
      const contentType = response.headers.get("content-type") ?? ""
      if (contentType.includes("text/event-stream")) {
        const line = text.split("\n").find((entry) => entry.startsWith("data: "))
        if (!line) throw new Error(`Missing SSE data line in response: ${text}`)
        return JSON.parse(line.slice("data: ".length))
      }
      return JSON.parse(text)
    },
  }
}

describe("AntigravityMcpBridge", () => {
  test("filters to OpenCode app tools and compacts oversized descriptions", () => {
    const longDesc = "OpenCode subagent launcher. ".repeat(60)
    const tools = AntigravityMcpBridge.mcpToolsFromDefinitions([
      makeDef("subagent", longDesc),
      makeDef("question", "Ask the user"),
      makeDef("opencode_artifact_create", "Create an artifact"),
      makeDef("read", "Read file"),
      makeDef("edit", "Edit file"),
      makeDef("shell", "Run shell command"),
      makeDef("execute", "Code Mode execute"),
    ])
    expect(tools.map((t) => t.name)).toEqual(["subagent", "question", "opencode_artifact_create"])
    expect(Buffer.byteLength(tools[0]!.description ?? "", "utf8")).toBeLessThanOrEqual(
      AntigravityMcpBridge.MAX_DESCRIPTION_BYTES,
    )
    expect(tools[0]!.description?.endsWith("...")).toBe(true)
  })

  test("compacts nested schema descriptions, strips examples/$comment, and keeps verbose subagent schema under 1.2 KB", () => {
    const [tool] = AntigravityMcpBridge.mcpToolsFromDefinitions([
      makeDef(
        "subagent",
        "Spawns an agent in a child session to work on the specified task. Subagents always run in the background: the call returns immediately with a sessionID, and you receive a background-result message when the child goes idle. Pass sessionID to continue.",
        {
          type: "object",
          $comment: "internal schema note",
          examples: [{ agent: "explore", description: "Search repo", prompt: "Find callers" }],
          properties: {
            agent: {
              type: "string",
              description:
                "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, pick a suitable agent and pass the name through model.",
            },
            description: {
              type: "string",
              description: "A short 3-5 word label for the task, displayed to the user",
            },
            examples: {
              type: "object",
              description: "Parameter literally named examples should remain",
            },
            model: {
              type: "string",
              description:
                'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model written as "providerID/modelID" or "providerID/modelID#variant". Do not guess the ID.',
            },
            prompt: {
              type: "string",
              description: "The task for the subagent to perform",
            },
            sessionID: {
              type: "string",
              description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
            },
          },
          required: ["agent", "description", "prompt"],
          additionalProperties: false,
        },
      ),
    ])
    const schema = tool!.inputSchema as {
      $comment?: unknown
      examples?: unknown
      properties: Record<string, { description?: string }>
    }
    expect(schema.$comment).toBeUndefined()
    expect(schema.examples).toBeUndefined()
    expect(schema.properties.examples?.description).toBe("Parameter literally named examples should remain")
    expect(schema.properties.description?.description).toBe("A short 3-5 word label for the task, displayed to the user")
    for (const prop of Object.values(schema.properties)) {
      if (prop.description === undefined) continue
      expect(Buffer.byteLength(prop.description, "utf8")).toBeLessThanOrEqual(
        AntigravityMcpBridge.MAX_FIELD_DESCRIPTION_BYTES,
      )
    }
    expect(Buffer.byteLength(JSON.stringify(tool), "utf8")).toBeLessThan(1200)
  })

  test("builds compact host instructions only for exposed allowlisted tools", () => {
    expect(AntigravityMcpBridge.buildHostInstructions([makeDef("read", "Read"), makeDef("shell", "Shell")])).toBe("")
    const instructions = AntigravityMcpBridge.buildHostInstructions([
      makeDef("read", "Read"),
      makeDef("subagent", "Delegate"),
      makeDef("opencode_artifact_create", "Create artifact"),
      makeDef("opencode_artifact_update", "Update artifact"),
    ])
    expect(instructions).toContain("<opencode_instructions>")
    expect(instructions).toContain('The "opencode" MCP server')
    expect(instructions).toContain("- subagent:")
    expect(instructions).toContain("- opencode_artifact_create, opencode_artifact_update:")
    expect(instructions).not.toContain("websearch")
    expect(instructions).not.toContain("opencode_artifact_delete")
  })

  test("serves bearer-protected loopback HTTP MCP, unwraps quoted keys, and rejects disallowed/unbound calls", async () => {
    const received: Array<{ name: string; input: unknown }> = []
    const defs = [
      makeDef("subagent", "Delegate to an OpenCode subagent"),
      makeDef("shell", "Should never be exposed"),
    ]
    const snapshot: Tool.Snapshot = {
      definitions: defs,
      execute: (req) =>
        Effect.sync(() => {
          received.push({ name: req.call.name, input: req.call.input })
          return {
            content: [
              { type: "text" as const, text: "subagent ok" },
              { type: "file" as const, uri: "data:image/png;base64,AAAA", mime: "image/png" },
            ],
          }
        }),
    }

    const bridge = await AntigravityMcpBridge.start(defs)
    try {
      const noAuth = await postMcp(bridge.url, undefined, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })
      expect(noAuth.status).toBe(401)

      const badAuth = await postMcp(bridge.url, "wrong-token", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })
      expect(badAuth.status).toBe(401)

      const listRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      })
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
      expect(listJson.result.tools.map((t) => t.name)).toEqual(["subagent"])

      const unboundRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "subagent", arguments: { prompt: "hi" } },
      })
      const unboundJson = (await unboundRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      expect(unboundJson.result.isError).toBe(true)

      bridge.bind({
        sessionID: "ses_test" as SessionSchema.ID,
        agent: "build" as Agent.ID,
        assistantMessageID: "msg_test" as SessionMessage.ID,
        snapshot,
        run: (eff) => Effect.runPromise(eff),
      })

      const callRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "subagent",
          arguments: { prompt: "inspect", '"mAP50-95"': 0.8 },
        },
      })
      const callJson = (await callRes.json()) as {
        result: { isError?: boolean; content: Array<{ type: string; text?: string; mimeType?: string; data?: string }> }
      }
      expect(callJson.result.isError).toBeUndefined()
      expect(received).toEqual([{ name: "subagent", input: { prompt: "inspect", "mAP50-95": 0.8 } }])
      expect(callJson.result.content).toEqual([
        { type: "text", text: "subagent ok" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ])

      const deniedRes = await postMcp(bridge.url, bridge.token, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "shell", arguments: { command: "echo nope" } },
      })
      const deniedJson = (await deniedRes.json()) as { result: { isError?: boolean } }
      expect(deniedJson.result.isError).toBe(true)
      expect(received).toHaveLength(1)
    } finally {
      await bridge.close()
    }
  })
})
