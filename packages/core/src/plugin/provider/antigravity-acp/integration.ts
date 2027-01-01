export * as AntigravityIntegration from "./integration.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream, SubscriptionRef } from "effect"
import type { IntegrationConnection } from "../../../integration/connection.js"
import { ProviderRefresh } from "../refresh.js"
import { AntigravityProbe } from "./probe.js"
import { AntigravityProvider } from "./provider.js"
import type { AntigravityStatus } from "./status.js"

export const METHOD_ID = "agy-login"

export const register = Effect.fn("AntigravityIntegration.register")(function* (
  ctx: Context,
  status: AntigravityStatus.Interface,
) {
  yield* ctx.integration.transform((editor) => {
    editor.update(AntigravityProvider.ID, (integration) => {
      integration.name = "Antigravity (ACP)"
    })
    editor.method.update({
      integrationID: AntigravityProvider.ID,
      method: { id: METHOD_ID, type: "external", label: "Antigravity (agy acp)" },
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type === "checking") return
        const connection = yield* ctx.integration.connection.active(AntigravityProvider.ID)
        if (!connection) return
        yield* ctx.integration.connection.status({
          integrationID: AntigravityProvider.ID,
          connection,
          status: problem(state),
        })
      }),
    ),
    Effect.forkScoped,
  )

  yield* ProviderRefresh.onSwitch(AntigravityProvider.ID, status.refresh())
})

function problem(state: AntigravityStatus.State): IntegrationConnection.Status | undefined {
  if (state.type === "missing") {
    return {
      status: "needs_auth",
      message: `Antigravity CLI (agy) is not installed. Install it, then run \`${AntigravityProbe.LOGIN_COMMAND}\`.`,
      url: AntigravityProbe.DOCS_URL,
    }
  }
  if (state.type === "needs_auth") {
    return {
      status: "needs_auth",
      message: state.message,
      url: AntigravityProbe.DOCS_URL,
    }
  }
  if (state.type === "failed") {
    return {
      status: "needs_auth",
      message: state.message,
      url: AntigravityProbe.DOCS_URL,
    }
  }
  return undefined
}
