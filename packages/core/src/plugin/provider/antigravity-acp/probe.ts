export * as AntigravityProbe from "./probe.js"

import type {
  AgentCapabilities,
  NewSessionResponse,
  SessionConfigOption,
  SessionConfigSelectOption,
} from "@agentclientprotocol/sdk"
import { isRecord } from "@opencode/util/record"
import { Effect } from "effect"
import type { AntigravityIO } from "./io.js"

export const AUTH_REQUIRED_CODE = -32000
export const SESSION_NOT_FOUND_CODE = -32002
export const LOGIN_COMMAND = "agy acp --login"
export const DOCS_URL = "https://antigravity.google/docs/ide/extensions/acp/"

export interface ModelInfo {
  readonly id: string
  readonly name: string
  readonly efforts: readonly string[]
  readonly source: "config_option" | "legacy"
  readonly configID?: string
  readonly effortConfigID?: string
}

export interface ModeInfo {
  readonly id: string
  readonly name: string
}

export interface Result {
  readonly agentName?: string
  readonly capabilities?: AgentCapabilities
  readonly models: readonly ModelInfo[]
  readonly modes: readonly ModeInfo[]
  readonly currentModelID?: string
  readonly currentModeID?: string
  readonly currentEffort?: string
}

export type ProbeOutcome =
  | { readonly type: "ready"; readonly result: Result }
  | { readonly type: "needs_auth"; readonly message: string }
  | { readonly type: "failed"; readonly message: string }

export const run = Effect.fn("AntigravityProbe.run")(function* (input: {
  readonly io: AntigravityIO.Interface
  readonly executable: string
  readonly cwd: string
  readonly timeout?: number
}): Effect.fn.Return<ProbeOutcome> {
  const timeoutMs = input.timeout ?? 25_000
  const opened = yield* Effect.tryPromise({
    try: () =>
      input.io.open({
        executable: input.executable,
        cwd: input.cwd,
        env: input.io.env(),
        handlers: {
          onUpdate: () => undefined,
          onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        },
      }),
    catch: (cause) => cause,
  }).pipe(Effect.exit)
  if (opened._tag === "Failure") {
    return {
      type: "failed",
      message: formatError(opened.cause),
    }
  }
  const handle = opened.value
  return yield* Effect.tryPromise({
    try: async (): Promise<ProbeOutcome> => {
      const init = await withTimeout(
        handle.connection.agent.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "opencode", version: "1.0.0" },
        }),
        timeoutMs,
        "agy acp initialize timed out",
      )
      const session = await withTimeout(
        handle.connection.agent.request("session/new", {
          cwd: input.cwd,
          mcpServers: [],
        }),
        timeoutMs,
        "agy acp session/new timed out",
      )
      return {
        type: "ready",
        result: parseSession(session, {
          agentName: init.agentInfo?.name,
          capabilities: init.agentCapabilities,
        }),
      }
    },
    catch: (error): ProbeOutcome => {
      if (isAuthRequired(error)) {
        return {
          type: "needs_auth",
          message: `Sign in with \`${LOGIN_COMMAND}\`, then click Check again.`,
        }
      }
      const stderr = handle.stderr()
      const detail = error instanceof Error ? error.message : String(error)
      return {
        type: "failed",
        message: stderr ? `${detail}\n${stderr}` : detail,
      }
    },
  }).pipe(
    Effect.catch((outcome) => Effect.succeed(outcome)),
    Effect.ensuring(Effect.promise(() => handle.close())),
  )
})

const isSelectOption = (
  opt: SessionConfigOption,
): opt is Extract<SessionConfigOption, { type: "select" }> => opt.type === "select"

export function parseSession(
  response: NewSessionResponse,
  init?: { readonly agentName?: string; readonly capabilities?: AgentCapabilities },
): Result {
  const options = response.configOptions ?? []
  const modelOption = options.find((opt): opt is Extract<SessionConfigOption, { type: "select" }> => isSelectOption(opt) && opt.category === "model")
  const effortOption = options.find((opt): opt is Extract<SessionConfigOption, { type: "select" }> => isSelectOption(opt) && opt.category === "thought_level")
  const modeOption = options.find((opt): opt is Extract<SessionConfigOption, { type: "select" }> => isSelectOption(opt) && opt.category === "mode")
  const efforts = effortOption ? flattenOptions(effortOption).map((item) => item.value) : []
  const configModels = modelOption ? parseModelConfigOption(modelOption, efforts, effortOption?.id) : []
  const legacyModels = configModels.length > 0 ? [] : parseLegacyModels(response, efforts, effortOption?.id)
  const modes = response.modes?.availableModes
    ? response.modes.availableModes.map((mode) => ({ id: mode.id, name: mode.name }))
    : modeOption
      ? flattenOptions(modeOption).map((item) => ({ id: item.value, name: item.name }))
      : []
  return {
    agentName: init?.agentName,
    capabilities: init?.capabilities,
    models: configModels.length > 0 ? configModels : legacyModels,
    modes,
    currentModelID: modelOption ? modelOption.currentValue : readLegacyCurrentModel(response),
    currentModeID: response.modes?.currentModeId ?? (modeOption ? modeOption.currentValue : undefined),
    currentEffort: effortOption ? effortOption.currentValue : undefined,
  }
}

export function isAuthRequired(error: unknown) {
  return readErrorCode(error) === AUTH_REQUIRED_CODE
}

export function isSessionNotFound(error: unknown) {
  return readErrorCode(error) === SESSION_NOT_FOUND_CODE
}

export function readErrorCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined
  if (typeof error.code === "number") return error.code
  if (isRecord(error.error) && typeof error.error.code === "number") return error.error.code
  return undefined
}

function parseModelConfigOption(
  option: Extract<SessionConfigOption, { type: "select" }>,
  efforts: readonly string[],
  effortConfigID: string | undefined,
): ModelInfo[] {
  return flattenOptions(option).map((item) => ({
    id: item.value,
    name: item.name,
    efforts,
    source: "config_option" as const,
    configID: option.id,
    ...(effortConfigID === undefined ? {} : { effortConfigID }),
  }))
}

function parseLegacyModels(
  response: NewSessionResponse,
  efforts: readonly string[],
  effortConfigID: string | undefined,
): ModelInfo[] {
  if (!isRecord(response) || !("models" in response)) return []
  const models = response.models
  if (!isRecord(models) || !Array.isArray(models.availableModels)) return []
  return models.availableModels.flatMap((item): ModelInfo[] => {
    if (!isRecord(item)) return []
    const id = typeof item.modelId === "string" ? item.modelId : typeof item.id === "string" ? item.id : undefined
    if (!id) return []
    const name = typeof item.name === "string" ? item.name : id
    return [
      {
        id,
        name,
        efforts,
        source: "legacy",
        ...(effortConfigID === undefined ? {} : { effortConfigID }),
      },
    ]
  })
}

function readLegacyCurrentModel(response: NewSessionResponse): string | undefined {
  if (!isRecord(response) || !("models" in response) || !isRecord(response.models)) return undefined
  return typeof response.models.currentModelId === "string" ? response.models.currentModelId : undefined
}

function flattenOptions(option: Extract<SessionConfigOption, { type: "select" }>): SessionConfigSelectOption[] {
  return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]))
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function formatError(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  if (isRecord(cause) && cause.error instanceof Error) return cause.error.message
  return String(cause)
}
