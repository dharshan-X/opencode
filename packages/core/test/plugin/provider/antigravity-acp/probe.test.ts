import { RequestError } from "@agentclientprotocol/sdk"
import { AntigravityProbe } from "@opencode/core/plugin/provider/antigravity-acp/probe"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { createFakeIO } from "./fake-io"

describe("AntigravityProbe", () => {
  test("parses models, thinking levels, and modes from configOptions", async () => {
    const { io, calls } = createFakeIO()
    const outcome = await Effect.runPromise(
      AntigravityProbe.run({ io, executable: "/usr/local/bin/agy", cwd: "/tmp" }),
    )
    expect(outcome.type).toBe("ready")
    if (outcome.type !== "ready") return
    expect(outcome.result.agentName).toBe("Antigravity ACP Server")
    expect(outcome.result.models).toEqual([
      {
        id: "gemini-helium",
        name: "Gemini Helium",
        efforts: ["low", "medium", "high"],
        source: "config_option",
        configID: "model",
        effortConfigID: "thought_level",
      },
      {
        id: "gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
        efforts: ["low", "medium", "high"],
        source: "config_option",
        configID: "model",
        effortConfigID: "thought_level",
      },
    ])
    expect(outcome.result.modes).toEqual([
      { id: "default", name: "Default" },
      { id: "accept-edits", name: "Accept edits" },
      { id: "plan", name: "Plan" },
    ])
    expect(calls.closes).toBe(1)
  })

  test("falls back to legacy models.availableModels when configOptions omits model", () => {
    const parsed = AntigravityProbe.parseSession({
      sessionId: "s-1",
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
      models: {
        currentModelId: "gemini-pro",
        availableModels: [{ modelId: "gemini-pro", name: "Gemini Pro" }],
      },
    } as Parameters<typeof AntigravityProbe.parseSession>[0])
    expect(parsed.models).toEqual([
      {
        id: "gemini-pro",
        name: "Gemini Pro",
        efforts: [],
        source: "legacy",
      },
    ])
    expect(parsed.currentModelID).toBe("gemini-pro")
  })

  test("maps JSON-RPC -32000 to needs_auth", async () => {
    const { io } = createFakeIO({ authRequired: true })
    const outcome = await Effect.runPromise(
      AntigravityProbe.run({ io, executable: "/usr/local/bin/agy", cwd: "/tmp" }),
    )
    expect(outcome.type).toBe("needs_auth")
    if (outcome.type !== "needs_auth") return
    expect(outcome.message).toContain("agy acp --login")
  })

  test("includes stderr details when open fails or errors", async () => {
    const { io } = createFakeIO({
      stderr: "boom on stderr",
      sessionResponse: () => {
        throw new RequestError(-32603, "bad session")
      },
    })
    const outcome = await Effect.runPromise(
      AntigravityProbe.run({ io, executable: "/usr/local/bin/agy", cwd: "/tmp" }),
    )
    expect(outcome.type).toBe("failed")
    if (outcome.type !== "failed") return
    expect(outcome.message).toContain("bad session")
    expect(outcome.message).toContain("boom on stderr")
  })
})
