export * as AcpAgent from "./acp-agent.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Scope } from "effect"
import type { Provider } from "../provider.js"
import type { Tool } from "../tool.js"
import type { SessionContext } from "./context.js"
import type { SessionCwd } from "./cwd.js"
import type { SessionMessage } from "./message.js"
import type { SessionRunner } from "./runner/index.js"
import type { SessionRunnerModel } from "./runner/model.js"
import type { SessionSchema } from "./schema.js"

export interface StepInput {
  readonly session: SessionSchema.Info
  readonly agent: SessionContext.Loaded["agent"]
  readonly model: SessionRunnerModel.Resolved
  readonly messages: SessionContext.Loaded["messages"]
  readonly tools?: Tool.Snapshot
  readonly cwd?: SessionCwd.Resolved | undefined
  readonly assistantMessageID: SessionMessage.ID
  readonly interruption?: () => "user" | "shutdown" | undefined
  readonly stopReason?: (reason: "user") => Effect.Effect<void>
}

export interface Handler {
  /** Runs one external ACP agent turn and returns whether OpenCode should continue stepping. */
  readonly runStep: (input: StepInput) => Effect.Effect<boolean, SessionRunner.RunError>
}

export interface Interface {
  readonly register: (providerID: Provider.ID, handler: Handler) => Effect.Effect<void, never, Scope.Scope>
  readonly get: (providerID: Provider.ID) => Effect.Effect<Handler | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AcpAgent") {}

const layer = Layer.effect(
  Service,
  Effect.sync(() => {
    const handlers = new Map<Provider.ID, Handler>()
    return Service.of({
      register: (providerID, handler) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const previous = handlers.get(providerID)
            handlers.set(providerID, handler)
            return previous
          }),
          (previous) =>
            Effect.sync(() => {
              if (handlers.get(providerID) !== handler) return
              if (previous) handlers.set(providerID, previous)
              if (!previous) handlers.delete(providerID)
            }),
        ).pipe(Effect.asVoid),
      get: (providerID) => Effect.sync(() => handlers.get(providerID)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [],
})
