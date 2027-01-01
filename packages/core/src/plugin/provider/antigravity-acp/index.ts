import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { Bus } from "../../../bus.js"
import { Config } from "../../../config.js"
import { Environment } from "../../../environment/index.js"
import { Flag } from "../../../flag.js"
import { Mcp } from "../../../mcp/index.js"
import { Permission } from "../../../permission.js"
import { AcpAgent } from "../../../session/acp-agent.js"
import type { PluginInternal } from "../../internal.js"
import { AntigravityIntegration } from "./integration.js"
import { AntigravityIO } from "./io.js"
import { AntigravityProvider } from "./provider.js"
import { AntigravityRunner } from "./runner.js"
import { AntigravitySessions } from "./sessions.js"
import { AntigravityStatus } from "./status.js"

export const ID = "opencode.provider.antigravity-acp"

export const make = (io: AntigravityIO.Interface, registry = AntigravitySessions.registry()) =>
  define({
    id: ID,
    effect: Effect.fn("AntigravityAcp.Plugin")(function* (ctx) {
      const flags = yield* Flag.Service
      if (!(yield* flags.enabled("antigravity_acp"))) return

      const environment = yield* Effect.serviceOption(Environment.Service)
      const remote = Option.isSome(environment) && !environment.value.local
      if (remote) return

      const bus = yield* Bus.Service
      const config = yield* Config.Service
      const mcp = yield* Mcp.Service
      const permission = yield* Permission.Service
      const acpAgents = yield* AcpAgent.Service

      const status = yield* AntigravityStatus.make(io, ctx.location.directory)
      const sessions = yield* registry.attach({ io, storage: ctx.storage })

      yield* acpAgents.register(
        AntigravityProvider.ID,
        AntigravityRunner.make({
          io,
          bus,
          config,
          mcp,
          permission,
          status,
          sessions,
          storage: ctx.storage,
          defaultDirectory: ctx.location.directory,
        }),
      )

      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
          ],
        })
        .pipe(
          Stream.runForEach((event) =>
            event.type === "session.deleted"
              ? sessions.remove(event.data.sessionID)
              : sessions.idle(event.data.sessionID),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )

      yield* ctx.session.hook("experimental.idle", (event) =>
        Effect.gen(function* () {
          if (event.background.length > 0) return
          const session = yield* ctx.session.get({ sessionID: event.sessionID }).pipe(Effect.option)
          if (Option.isSome(session) && session.value.parentID) yield* sessions.retire(event.sessionID)
        }),
      )

      yield* AntigravityProvider.register(ctx, status)
      yield* AntigravityIntegration.register(ctx, status)
    }),
  } satisfies PluginInternal.InternalPlugin)

export const AntigravityAcpPlugin = make(AntigravityIO.real)
