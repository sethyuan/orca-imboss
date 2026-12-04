import type { ModelOption } from "@shared/types";
import type { SelectOption } from "./components/select";

/** `"<provider>/<modelId>"` — the value every model select stores. */
export function modelRef(model: ModelOption): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Rows for a model select: one per model, plus the caller's leading row (None /
 * Default) when it has one.
 *
 * The id stays the label because that is the stored value and the name the app
 * uses everywhere. The catalog's friendly name rides in `note`, which the panel
 * also matches when it is searchable — so "claude" and "opencode-go" both find
 * the same row.
 */
export function modelSelectOptions(
  models: readonly ModelOption[],
  leading?: SelectOption,
): SelectOption[] {
  const rows = models.map((model): SelectOption => {
    const name = model.name.trim();
    const row: SelectOption = {
      value: modelRef(model),
      label: modelRef(model),
    };
    if (name.length > 0 && name !== model.id) row.note = name;
    return row;
  });
  return leading === undefined ? rows : [leading, ...rows];
}
