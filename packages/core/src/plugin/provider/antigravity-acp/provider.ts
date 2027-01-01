export * as AntigravityProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema, Stream } from "effect"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import type { AntigravityProbe } from "./probe.js"
import type { AntigravityStatus } from "./status.js"

export const ID = Provider.ID.antigravityAcp
export const PACKAGE = "@opencode/antigravity-acp"

const CatalogModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  source: Schema.Literals(["config_option", "legacy"]),
  configID: Schema.optionalKey(Schema.String),
  effortConfigID: Schema.optionalKey(Schema.String),
})
export type CatalogModel = typeof CatalogModel.Type

const Catalog = Schema.Struct({
  stamp: Schema.optionalKey(Schema.String),
  models: Schema.Array(CatalogModel),
  modes: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
type Catalog = typeof Catalog.Type

const CATALOG_KEY = "models"

export const readCatalog = Effect.fn("AntigravityProvider.readCatalog")(function* (storage: Context["storage"]) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* storage.get(CATALOG_KEY))
  return Option.getOrElse(saved, (): Catalog => ({ models: [], modes: [] }))
})

export const register = Effect.fn("AntigravityProvider.register")(function* (
  ctx: Context,
  status: AntigravityStatus.Interface,
) {
  const current = {
    catalog: yield* readCatalog(ctx.storage),
    connection: yield* ctx.integration.connection.active(ID),
  }

  yield* ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: ID,
        name: "Antigravity (ACP)",
        activation: "auto",
        package: PACKAGE,
      },
      models: current.connection ? current.catalog.models.map(toModel) : [],
      sourceConnection: current.connection,
    })
  })

  yield* status.updates.pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        const next: Catalog = {
          stamp: state.stamp,
          models: state.probe.models.map(fromProbeModel),
          modes: state.probe.modes.map((mode) => ({ id: mode.id, name: mode.name })),
        }
        current.catalog = next
        current.connection = yield* ctx.integration.connection.active(ID)
        yield* ctx.storage.set(CATALOG_KEY, next)
        yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )
})

function fromProbeModel(model: AntigravityProbe.ModelInfo): CatalogModel {
  return {
    id: model.id,
    name: model.name,
    efforts: [...model.efforts],
    source: model.source,
    ...(model.configID === undefined ? {} : { configID: model.configID }),
    ...(model.effortConfigID === undefined ? {} : { effortConfigID: model.effortConfigID }),
  }
}

function toModel(model: CatalogModel): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  return {
    ...defaults,
    name: model.name,
    limit: { context: 1_000_000, output: 0 },
    capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    // Usage counts against the user's Google AI Pro/Ultra plan.
    cost: [],
  }
}
