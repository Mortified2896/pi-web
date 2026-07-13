// Pure helpers for the model picker dialog.
//
// The picker is rendered by Lit (see PiWebApp.openModelDialog) but
// the option-building step is non-visual and has been factored out of
// the component so it can be exercised by `vitest` without spinning
// up the Lit runtime, the WebSocket layer, or a real session.
//
// The visible label of each picker row MUST be the provider-registered
// display `name` when present so combo providers (e.g. OmniRoute)
// can show a friendly label such as `OmniRoute Coding Best` rather
// than the raw model id (`auto/best-coding`). The `value` (and
// therefore the exact model id that `setModel` will see) stays
// verbatim; only the visible label changes.

import type { CommandOption } from "../api";
import type { SessionModel } from "../../../shared/apiTypes";

export interface ModelDialogCurrentSelection {
  provider?: string;
  id?: string;
}

export interface ModelDialogOptions {
  title: "Select Model";
  selectedValue?: string;
  options: CommandOption[];
}

/**
 * Build the option list for the model picker dialog.
 *
 *   models          : the catalog returned by `GET /sessions/<id>/models`
 *   current         : the currently selected (provider, id) pair, if any
 *
 * Each row's visible `label` is `model.name` when present and
 * non-empty, otherwise it falls back to `model.id` so any model
 * without a registered `name` still renders usably. The `value` is
 * always `"<provider>/<id>"` and is the only thing that flows to
 * `setModel()`, so the wire contract (provider + exact model id) is
 * preserved.
 */
export function buildModelDialogOptions(
  models: readonly SessionModel[] | null | undefined,
  current: ModelDialogCurrentSelection | undefined,
): ModelDialogOptions {
  const list = Array.isArray(models) ? models : [];
  const currentProvider = typeof current?.provider === "string" ? current.provider : undefined;
  const currentId = typeof current?.id === "string" ? current.id : undefined;

  return {
    title: "Select Model",
    ...(currentProvider !== undefined && currentId !== undefined
      ? { selectedValue: `${currentProvider}/${currentId}` }
      : {}),
    options: list.map((model: SessionModel) => buildModelDialogOption(model, currentProvider, currentId)),
  };
}

/**
 * Build a single picker option from a `SessionModel`. Exported for
 * unit tests that want to assert on a single row.
 */
export function buildModelDialogOption(
  model: SessionModel,
  currentProvider: string | undefined,
  currentId: string | undefined,
): CommandOption {
  const provider = typeof model.provider === "string" ? model.provider : "";
  const id = typeof model.id === "string" ? model.id : "";
  const isCurrent = provider === currentProvider && id === currentId;
  const displayName =
    typeof model.name === "string" && model.name.trim().length > 0
      ? model.name.trim()
      : id;
  return {
    value: `${provider}/${id}`,
    label: `${displayName}${isCurrent ? " ✓ current" : ""}`,
    description: provider,
  };
}
