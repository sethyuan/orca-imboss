import { t } from "@shared/l10n";
import type {
  AgentPrompt,
  AgentPromptInput,
  AgentPromptPatch,
} from "@shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appStore, useApp } from "../../../../app-store";
import { useDebouncedValue } from "../../../../hooks/use-debounced-value";
import { useModuleFilter } from "../../../../hooks/use-module-filter";
import { useMultiSelect } from "../../../../hooks/use-multi-select";
import { Avatar } from "../../../avatar";
import { Button } from "../../../button";
import { ContextMenu, type ContextMenuState } from "../../../context-menu";
import { DetailBody } from "../../../detail-pane/detail-body";
import { ItemList } from "../../../item-list";
import { ListPane } from "../../../list-pane";
import { ListRow } from "../../../list-row";
import { Modal } from "../../../modal";
import { ModuleNotice } from "../../../module-notice";
import { SearchInput } from "../../../search-input";
import { PromptAddModal } from "../../prompts/prompt-add-modal";
import { PromptDetail } from "../../prompts/prompt-detail";
import "../settings-split.css";

/** Documented spelling of the prompts folder (`~/.imboss` can be relocated). */
const PROMPTS_DIR_LABEL = "~/.imboss/agent/prompts";

/**
 * Settings › Prompts — the boss's prompt templates, embedded in the Settings
 * detail pane as a nested master/detail split (prompt list + editor).
 *
 * A prompt is one file under `~/.imboss/agent/prompts`; the composer's `/`
 * popup pastes its body into the message, so this page and that popup read the
 * same store slice (`data.prompts`). Files can also change outside the app (the
 * assistant's `prompt-management` skill writes them), which is why every entry
 * to the section re-lists them.
 */
export function SettingsPrompts(): React.JSX.Element {
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const { query, setQuery } = useModuleFilter("settings-prompts");
  const debouncedQuery = useDebouncedValue(query);
  const [addOpen, setAddOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteNames, setDeleteNames] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);

  const { data } = useApp();
  const loading = data.prompts.loading;
  const listError = data.prompts.error;

  const prompts = useMemo((): readonly AgentPrompt[] => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!needle) return data.prompts.items;
    return data.prompts.items.filter(
      (prompt) =>
        prompt.name.toLowerCase().includes(needle) ||
        prompt.description.toLowerCase().includes(needle),
    );
  }, [data.prompts.items, debouncedQuery]);

  const multi = useMultiSelect<AgentPrompt, string>({
    getKey: (prompt) => prompt.name,
    items: prompts,
    onActivate: (prompt) => setSelectedName(prompt.name),
  });
  const clearSelection = multi.clear;
  const selectSelection = multi.select;
  const selectedNameRef = useRef<string | null>(null);
  selectedNameRef.current = selectedName;

  useEffect(() => {
    clearSelection();
  }, [clearSelection, debouncedQuery]);

  // Re-fetch on every entry: the files can change outside the app (the
  // assistant manages them too). First load shows the loading state, revisits
  // revalidate silently.
  useEffect(() => {
    void appStore.reloadPrompts();
  }, []);

  // Auto-select the first prompt after the list loads (and recover when the
  // selected one disappears, e.g. after a delete).
  useEffect(() => {
    if (loading) return;
    if (prompts.length === 0) {
      setSelectedName(null);
      clearSelection();
      return;
    }
    const current = selectedNameRef.current;
    const nextName =
      current !== null && prompts.some((prompt) => prompt.name === current)
        ? current
        : prompts[0].name;
    setSelectedName(nextName);
    selectSelection(nextName);
  }, [prompts, loading, clearSelection, selectSelection]);

  const selected =
    prompts.find((prompt) => prompt.name === selectedName) ?? null;

  const create = useCallback(
    async (input: AgentPromptInput): Promise<boolean> => {
      try {
        const created = await imb.prompts.create(input);
        appStore.putPrompt(created);
        setSelectedName(created.name);
        setError(null);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [],
  );

  const patch = useCallback(
    async (name: string, next: AgentPromptPatch): Promise<void> => {
      const updated = await imb.prompts.update(name, next);
      appStore.putPrompt(updated);
    },
    [],
  );

  const remove = useCallback(async (name: string): Promise<void> => {
    try {
      await imb.prompts.remove(name);
      appStore.removePrompt(name);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const deleteSelected = useCallback(async (): Promise<void> => {
    if (deleteNames.length === 0) return;
    setDeleteOpen(false);
    for (const name of deleteNames) await remove(name);
    // Drop the just-deleted keys so a later bulk action only sees the live list.
    clearSelection();
  }, [deleteNames, remove, clearSelection]);

  const toggleSelectAll = useCallback((): void => {
    if (multi.selectedKeys.size === prompts.length && prompts.length > 0) {
      multi.clear();
    } else {
      multi.selectAll();
    }
  }, [multi, prompts.length]);

  const list = (
    <ListPane
      title={t("Custom prompts")}
      search={
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={t("Search custom prompt name or description")}
        />
      }
      footer={
        <Button block onClick={() => setAddOpen(true)}>
          {t("New custom prompt")}
        </Button>
      }
    >
      <ItemList
        items={prompts}
        getItemKey={(prompt) => prompt.name}
        loading={loading}
        loadError={listError}
        emptyMessage={
          debouncedQuery.trim().length > 0
            ? t("No custom prompts match your search")
            : t("No custom prompts yet")
        }
        selectable
        selectedKeys={multi.selectedKeys}
        onItemClick={(prompt, index, mods) =>
          multi.onItemClick(prompt, index, mods)
        }
        renderItem={(prompt, { selected: isSelectedRow }) => (
          <ListRow
            active={prompt.name === selectedName}
            selected={isSelectedRow}
            avatar={
              <Avatar
                letter={prompt.name.slice(0, 1) || "/"}
                name={prompt.name}
                alt
              />
            }
            name={prompt.name}
            sub={prompt.description || "—"}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtxMenu({
                x: e.clientX,
                y: e.clientY,
                items: [
                  {
                    key: "select-all",
                    label: t("Select all"),
                    onSelect: toggleSelectAll,
                  },
                  {
                    key: "delete",
                    label: t("Delete"),
                    danger: true,
                    onSelect: () => {
                      // Selection-aware: a right-click on an already-selected
                      // row deletes the whole selection; otherwise only the
                      // right-clicked prompt.
                      setDeleteNames(
                        multi.selectedKeys.has(prompt.name)
                          ? [...multi.selectedKeys]
                          : [prompt.name],
                      );
                      setDeleteOpen(true);
                    },
                  },
                ],
              });
            }}
          />
        )}
      />
    </ListPane>
  );

  const detail = selected ? (
    <PromptDetail
      key={selected.name}
      prompt={selected}
      onPatch={(next) => patch(selected.name, next)}
      onRemove={() => void remove(selected.name)}
    />
  ) : null;

  return (
    <div className="imb-settings-split">
      <div className="imb-settings-split-list">{list}</div>
      <div className="imb-settings-split-detail">
        {detail ?? (
          <DetailBody>
            <p className="imb-module-note">
              {t("Custom prompts live in ${path}.", {
                path: PROMPTS_DIR_LABEL,
              })}
            </p>
          </DetailBody>
        )}
      </div>
      <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title={t("Delete custom prompts")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setDeleteOpen(false)}>
              {t("Cancel")}
            </Button>
            <Button variant="danger" onClick={() => void deleteSelected()}>
              {t("Delete")}
            </Button>
          </>
        }
      >
        <p className="imb-module-note">
          {t("Delete ${count} custom prompt(s)?", {
            count: String(deleteNames.length),
          })}
        </p>
      </Modal>
      <PromptAddModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreate={create}
      />
      {error !== null && (
        <ModuleNotice
          tone="error"
          message={error}
          onDismiss={() => setError(null)}
        />
      )}
    </div>
  );
}
