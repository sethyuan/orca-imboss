import { isAutoSkillName } from "@shared/constants/skills";
import { t } from "@shared/l10n";
import type { InstalledSkill, InstalledSkillSource } from "@shared/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { appStore, useApp } from "../../../../app-store";
import { useDebouncedValue } from "../../../../hooks/use-debounced-value";
import { useModuleFilter } from "../../../../hooks/use-module-filter";
import { useMultiSelect } from "../../../../hooks/use-multi-select";
import { chooseRemoteDirectory, isRemoteMode } from "../../../../remote-files";
import { Avatar } from "../../../avatar";
import { Button } from "../../../button";
import { ContextMenu, type ContextMenuState } from "../../../context-menu";
import { DetailBody } from "../../../detail-pane/detail-body";
import { DetailHead } from "../../../detail-pane/detail-head";
import { EmployeeAvatar } from "../../../employee-avatar";
import { ItemList } from "../../../item-list";
import { ListPane } from "../../../list-pane";
import { ListRow } from "../../../list-row";
import { Modal } from "../../../modal";
import { ModuleNotice, useModuleNotice } from "../../../module-notice";
import { SearchInput } from "../../../search-input";
import { Tooltip } from "../../../tooltip";
import "../../module-common.css";
import "../settings-split.css";
import "./index.css";

/**
 * Display form of the two skills roots. The real paths are main-process state
 * (and `~/.imboss` can be relocated), so the UI shows the documented spellings.
 */
const SKILL_ROOT_LABELS: Record<InstalledSkillSource, string> = {
  imboss: "~/.imboss/agent/skills",
  agents: "~/.agents/skills",
};

/**
 * Settings › Skills — the installed-skills manager, embedded in the Settings
 * detail pane as a nested master/detail split (skill list + selected skill's
 * description). Moved out of the top-level nav so all configuration lives
 * under Settings.
 *
 * The list is the union of the app's own skills folder and the shared, read-only
 * `~/.agents/skills`; the detail pane names the source so "why is there no
 * Uninstall button" answers itself.
 */
export function SettingsSkills(): React.JSX.Element {
  const [selectedName, setSelectedName] = useState<string | null>(null);
  // Search text stored on the appStore so switching Settings sections / leaving
  // the Settings module does not lose it; session-only, cleared by a restart.
  // The input keeps the raw `query` (instant feedback); filtering uses the
  // debounced value so the list is not re-scanned on every keystroke.
  const { query, setQuery } = useModuleFilter("settings-skills");
  const debouncedQuery = useDebouncedValue(query);
  const [busy, setBusy] = useState(false);
  const [uninstallTarget, setUninstallTarget] = useState<InstalledSkill | null>(
    null,
  );
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkNames, setBulkNames] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const notice = useModuleNotice();

  const { data } = useApp();
  const loading = data.skills.loading;
  const listError = data.skills.error;

  // Centralized in appStore (loaded on first visit); filter client-side.
  const skills = useMemo((): readonly InstalledSkill[] => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!needle) return data.skills.items;
    return data.skills.items.filter(
      (skill) =>
        skill.name.toLowerCase().includes(needle) ||
        (skill.description ?? "").toLowerCase().includes(needle),
    );
  }, [data.skills.items, debouncedQuery]);

  const multi = useMultiSelect<InstalledSkill, string>({
    getKey: (skill) => skill.name,
    items: skills,
    onActivate: (skill) => setSelectedName(skill.name),
  });
  const clearSelection = multi.clear;
  const selectSelection = multi.select;
  const selectedNameRef = useRef<string | null>(null);
  selectedNameRef.current = selectedName;

  // Query changes reset the selection.
  useEffect(() => {
    clearSelection();
  }, [clearSelection, debouncedQuery]);

  // Re-fetch on every entry: skills live on the filesystem and can change
  // outside the app. Employees are loaded too — the uninstall confirmation
  // counts the employees that select a skill, and reading the collection is
  // what triggers the capability-reference self-heal in main. First load shows
  // the loading state; revisits revalidate silently.
  useEffect(() => {
    void appStore.reloadSkills();
    appStore.ensureEmployees();
  }, []);

  // Auto-select the first skill after the list loads (and recover when the
  // selected skill disappears, e.g. uninstall). The resolved active item is
  // mirrored into `selectedKeys` so the active row is always selected.
  useEffect(() => {
    if (loading) return;
    if (skills.length === 0) {
      setSelectedName(null);
      clearSelection();
      return;
    }
    const current = selectedNameRef.current;
    const nextName =
      current !== null && skills.some((skill) => skill.name === current)
        ? current
        : skills[0].name;
    setSelectedName(nextName);
    selectSelection(nextName);
  }, [skills, loading, clearSelection, selectSelection]);

  const importFromFolder = async (): Promise<void> => {
    setBusy(true);
    try {
      // Remote: pick the skill folder(s) on the backend, then install from those
      // paths (the backend has no way to show a dialog).
      const names = isRemoteMode()
        ? await installRemoteSkillFolder()
        : await imb.skills.install();
      // `null` = user cancelled; `[]` = nothing importable. Best-effort import:
      // keep any valid skills with no UI feedback beyond re-listing them.
      if (names !== null && names.length > 0) {
        await appStore.reloadSkills();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const uninstall = async (skill: InstalledSkill): Promise<void> => {
    setBusy(true);
    try {
      const result = await imb.skills.uninstall(skill.name);
      setUninstallTarget(null);
      await appStore.reloadSkills();
      reportUnlinked(result.unlinkedEmployeeIds);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const uninstallSelected = async (): Promise<void> => {
    if (bulkNames.length === 0) return;
    setBusy(true);
    try {
      const unlinked = new Set<number>();
      for (const name of bulkNames) {
        const result = await imb.skills.uninstall(name);
        for (const id of result.unlinkedEmployeeIds) unlinked.add(id);
      }
      setBulkOpen(false);
      await appStore.reloadSkills();
      reportUnlinked([...unlinked]);
      // Drop the just-uninstalled keys so a subsequent bulk action only acts
      // on the live list.
      clearSelection();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleSelectAll = useCallback((): void => {
    if (multi.selectedKeys.size === skills.length && skills.length > 0) {
      multi.clear();
    } else {
      multi.selectAll();
    }
  }, [multi, skills.length]);

  const selected = skills.find((skill) => skill.name === selectedName) ?? null;

  /**
   * Only the shared `~/.agents/skills` folder is read-only; anything else is
   * the app's own skill. Written as an allow-list of the *external* value so a
   * remote backend that predates the `source` field still behaves (it could
   * only ever have listed the app's own folder).
   */
  const isReadOnly = (skill: InstalledSkill): boolean =>
    skill.source === "agents";

  /** Skill name → whether the entry is read-only (see `isReadOnly`). */
  const readOnlyByName = useMemo((): Map<string, boolean> => {
    const map = new Map<string, boolean>();
    for (const skill of data.skills.items)
      map.set(skill.name, isReadOnly(skill));
    return map;
  }, [data.skills.items]);

  /**
   * Only app-owned skills can be uninstalled: the shared folder belongs to other
   * agent tools (main enforces this too, this is only what the UI offers).
   */
  const removableNames = (names: readonly string[]): string[] =>
    names.filter((name) => readOnlyByName.get(name) !== true);

  /**
   * Employees currently selecting any of `names`, in the store's order (id
   * ascending, so the assistant leads). Active employees only: the list
   * excludes soft-deleted ones, which have no reachable detail page.
   */
  const employeesUsing = (
    names: readonly string[],
  ): { id: number; name: string }[] => {
    if (names.length === 0) return [];
    const set = new Set(names);
    return data.employees.items
      .filter((employee) => employee.skills.some((name) => set.has(name)))
      .map((employee) => ({ id: employee.id, name: employee.name }));
  };

  /** How many employees currently select any of `names` (drives the copy). */
  const linkedEmployeeCount = (names: readonly string[]): number =>
    employeesUsing(names).length;

  /** Report a cascade result ("unlinked from N employees") as a transient note. */
  const reportUnlinked = (employeeIds: readonly number[]): void => {
    if (employeeIds.length === 0) return;
    notice.show(
      t("Unlinked from ${count} employees.", {
        count: String(employeeIds.length),
      }),
    );
  };

  const uninstallAffected = linkedEmployeeCount(
    uninstallTarget ? [uninstallTarget.name] : [],
  );
  const bulkAffected = linkedEmployeeCount(bulkNames);
  const selectedEmployees = selected ? employeesUsing([selected.name]) : [];

  const list = (
    <ListPane
      title={t("Skills")}
      search={
        <SearchInput
          value={query}
          onValueChange={setQuery}
          placeholder={t("Search skill name or description")}
        />
      }
      footer={
        <Button block loading={busy} onClick={() => void importFromFolder()}>
          {t("Import Skills")}
        </Button>
      }
    >
      <ItemList
        items={skills}
        getItemKey={(skill) => skill.name}
        loading={loading}
        loadError={listError}
        emptyMessage={
          debouncedQuery.trim().length > 0
            ? t("No skills match your search")
            : t("No skills installed")
        }
        selectable
        selectedKeys={multi.selectedKeys}
        onItemClick={(skill, index, mods) =>
          multi.onItemClick(skill, index, mods)
        }
        renderItem={(skill, { selected: isSelectedRow }) => (
          <ListRow
            active={skill.name === selectedName}
            selected={isSelectedRow}
            avatar={
              <Avatar letter={skill.name.slice(0, 1)} name={skill.name} alt />
            }
            name={skill.name}
            sub={skill.description ?? "—"}
            badge={
              isAutoSkillName(skill.name) ? (
                <span className="imb-badge">{t("Experience")}</span>
              ) : undefined
            }
            onContextMenu={(e) => {
              e.preventDefault();
              // Selection-aware: a right-click on an already-selected row
              // targets the whole selection; otherwise only the right-clicked
              // skill (never a hidden select-all). Skills from the shared
              // read-only folder are dropped from the target list.
              const target = removableNames(
                multi.selectedKeys.has(skill.name)
                  ? [...multi.selectedKeys]
                  : [skill.name],
              );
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
                    key: "uninstall",
                    label: t("Uninstall"),
                    danger: true,
                    // Nothing here belongs to the app's own skills folder.
                    disabled: target.length === 0,
                    onSelect: () => {
                      setBulkNames(target);
                      setBulkOpen(true);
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
    <>
      <DetailHead
        eyebrow="Skill"
        title={selected.name}
        actions={
          isReadOnly(selected) ? undefined : (
            <Button
              variant="danger"
              size="sm"
              loading={busy}
              onClick={() => setUninstallTarget(selected)}
            >
              {t("Uninstall")}
            </Button>
          )
        }
      />
      <DetailBody style={{ paddingTop: "0" }}>
        <DetailReadOnlyDescription description={selected.description} />
        <p className="imb-module-note">
          {isReadOnly(selected)
            ? t("Read from ${path}; it is managed by another tool.", {
                path: SKILL_ROOT_LABELS.agents,
              })
            : t("Installed in ${path}", { path: SKILL_ROOT_LABELS.imboss })}
        </p>
        <section className="imb-skill-employees">
          <h3 className="imb-skill-employees-title">
            {t("Used by employees (${count})", {
              count: String(selectedEmployees.length),
            })}
          </h3>
          {selectedEmployees.length === 0 ? (
            <p className="imb-module-note">{t("No employee uses it.")}</p>
          ) : (
            <ul className="imb-skill-employee-list">
              {selectedEmployees.map((employee) => {
                const name = employee.name || t("Unnamed");
                return (
                  <li key={employee.id}>
                    <Tooltip content={t("View employee details")}>
                      <button
                        type="button"
                        className="imb-skill-employee-link"
                        // The tooltip is the visible hint; drop the native duplicate.
                        title=""
                        aria-label={`${t("View employee details")}: ${name}`}
                        onClick={() =>
                          void appStore.openEmployeeDetail(employee.id)
                        }
                      >
                        <EmployeeAvatar employeeId={employee.id} size={22} />
                        <span className="imb-skill-employee-name">{name}</span>
                      </button>
                    </Tooltip>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </DetailBody>
    </>
  ) : null;

  return (
    <div className="imb-settings-split">
      <div className="imb-settings-split-list">{list}</div>
      <div className="imb-settings-split-detail">{detail}</div>
      <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
      <Modal
        open={uninstallTarget !== null}
        onClose={() => setUninstallTarget(null)}
        title={t("Uninstall skill")}
        actions={
          <>
            <Button
              variant="secondary"
              onClick={() => setUninstallTarget(null)}
            >
              {t("Cancel")}
            </Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={() => {
                if (uninstallTarget) void uninstall(uninstallTarget);
              }}
            >
              {t("Uninstall")}
            </Button>
          </>
        }
      >
        <p className="imb-module-note">
          {uninstallAffected > 0
            ? t("Used by ${count} employees; they will be unlinked.", {
                count: String(uninstallAffected),
              })
            : t("No employee uses it.")}
        </p>
      </Modal>
      <Modal
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        title={t("Uninstall skills")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setBulkOpen(false)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="danger"
              loading={busy}
              onClick={() => void uninstallSelected()}
            >
              {t("Uninstall")}
            </Button>
          </>
        }
      >
        <p className="imb-module-note">
          {bulkAffected > 0
            ? t("Used by ${count} employees; they will be unlinked.", {
                count: String(bulkAffected),
              })
            : t("No employee uses it.")}
        </p>
      </Modal>
      {error !== null && (
        <ModuleNotice
          tone="error"
          message={error}
          onDismiss={() => setError(null)}
        />
      )}
      {notice.notice !== null && (
        <ModuleNotice message={notice.notice} onDismiss={notice.dismiss} />
      )}
    </div>
  );
}

/** Skill info is read-only (SKILL.md is the source of truth). */
function DetailReadOnlyDescription({
  description,
}: {
  description: string | null;
}): React.JSX.Element {
  return (
    <p className="imb-skill-readonly-text">
      {description && description.length > 0 ? description : "—"}
    </p>
  );
}

/**
 * Remote install: pick the skill folder on the backend, then let main install
 * from that absolute path (the local flow's native dialog cannot run there).
 * Returns the same shape as `imb.skills.install` — `null` = cancelled.
 */
async function installRemoteSkillFolder(): Promise<string[] | null> {
  const path = await chooseRemoteDirectory(
    t("Choose a skill folder on the server"),
  );
  if (path === null) return null;
  return await imb.skills.installFrom([path]);
}
