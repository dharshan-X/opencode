export * as AntigravityIO from "./io.js"

import type {
  ClientConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { realpath, stat } from "node:fs/promises"
import { Readable, Writable } from "node:stream"
import { which } from "../../../util/which.js"

const MAX_STDERR_BYTES = 16_384

export interface ClientHandlers {
  readonly onUpdate: (notification: SessionNotification) => Promise<void> | void
  readonly onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

export interface Handle {
  readonly connection: ClientConnection
  readonly stderr: () => string
  readonly exited: Promise<number | NodeJS.Signals | null>
  readonly close: () => Promise<void>
}

export interface OpenOptions {
  readonly executable: string
  readonly args?: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly handlers: ClientHandlers
}

export interface Interface {
  readonly which: () => string | undefined
  readonly stamp: (executable: string) => Promise<string | undefined>
  readonly env: () => NodeJS.ProcessEnv
  readonly open: (options: OpenOptions) => Promise<Handle>
}

export const real: Interface = {
  which: () => process.env.OPENCODE_AGY_PATH || which("agy") || undefined,
  stamp: async (executable) => {
    const target = await realpath(executable).catch(() => undefined)
    if (!target) return undefined
    const info = await stat(target).catch(() => undefined)
    if (!info) return undefined
    return `${target}:${info.size}:${info.mtimeMs}:${info.ino}`
  },
  env: () => process.env,
  open: async (options) => {
    const { client, ndJsonStream } = await import("@agentclientprotocol/sdk")
    const proc = CrossSpawnSpawner.spawn(options.executable, [...(options.args ?? ["acp"])], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    const stdin = proc.stdin
    const stdout = proc.stdout
    if (!stdin || !stdout) {
      proc.kill()
      throw new Error("Failed to open stdio pipes for agy acp")
    }
    let stderr = ""
    proc.stderr?.on("data", (chunk: Buffer | string) => {
      const next = stderr + chunk.toString()
      stderr = next.length > MAX_STDERR_BYTES ? next.slice(next.length - MAX_STDERR_BYTES) : next
    })
    const exited = new Promise<number | NodeJS.Signals | null>((resolve) => {
      proc.once("exit", (code, signal) => resolve(signal ?? code))
      proc.once("error", () => resolve(null))
    })
    const stream = ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout) as ReadableStream<Uint8Array>)
    const connection = client({ name: "opencode" })
      .onNotification("session/update", async (ctx) => {
        await options.handlers.onUpdate(ctx.params)
      })
      .onRequest("session/request_permission", async (ctx) => options.handlers.onPermission(ctx.params))
      .connect(stream)

    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      await Promise.resolve(connection.close()).catch(() => undefined)
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM")
        const timer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL")
        }, 2_000)
        timer.unref()
        await exited
        clearTimeout(timer)
      }
    }
    return {
      connection,
      stderr: () => stderr.trim(),
      exited,
      close,
    }
  },
}
