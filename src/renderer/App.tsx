import { SPEND_STATS_ENABLED } from "@shared/constants/spend";
import { useEffect } from "react";
import { parseSessionKey, useApp, type AppModule } from "./app-store";
import { AppShell } from "./components/app-shell";
import { ModuleNotice } from "./components/module-notice";
import { clearTtsError } from "./tts-player";
import { AgentSessionModule } from "./components/modules/agent-session/agent-session-module";
import { ChatModule } from "./components/modules/chat/chat-module";
import { CronModule } from "./components/modules/cron/cron-module";
import { EmployeesModule } from "./components/modules/employees/employees-module";
import { GroupChatModule } from "./components/modules/group-chat/group-chat-module";
import { MiniAppModule } from "./components/modules/miniapp/miniapp-module";
import { PathBrowserModal } from "./components/path-browser";
import { PathLinkHost } from "./components/path-link-host";
import { SettingsModule } from "./components/modules/settings/settings-module";
import { SpendModule } from "./components/modules/spend/spend-module";
import { WorkStatusHost } from "./components/modules/work-status/work-status-module/host";

const MODULE_VIEWS: Partial<Record<AppModule, () => React.JSX.Element>> = {
  chat: ChatModule,
  employees: EmployeesModule,
  cron: CronModule,
  settings: SettingsModule,
  // Pluggable feature: its own master switch (see `SPEND_STATS_ENABLED`).
  ...(SPEND_STATS_ENABLED ? { spend: SpendModule } : {}),
};

export default function App(): React.JSX.Element {
  // Subscribe to `locale` so that a language switch re-renders the whole tree
  // and every `t()` call re-evaluates against the new locale. Without this,
  // only components that read `locale` directly (e.g. SettingsGeneral) refresh;
  // the rest of the UI (nav, headers, modules) would wait for a restart.
  const { locale } = useApp();

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  return (
    <>
      <AppShell />
      <ActiveModule />
      {/* Always mounted so visited mini-app iframes survive module switches. */}
      <MiniAppModule />
      {/* Always mounted: the 3D work-status board must keep its camera, focus
          and zoom when the boss leaves it to open a chat and comes back. */}
      <WorkStatusHost />
      {/* Remote-only: the backend's folder picker, driven by any flow that
          needs a path on the server (see `remote-files.ts`). */}
      <PathBrowserModal />
      {/* Path links in rendered messages (reader / image viewer / folder / reveal). */}
      <PathLinkHost />
      <TtsNotice />
    </>
  );
}

/** One-shot, non-modal toast for a read-aloud failure (the message is already sanitized). */
function TtsNotice(): React.JSX.Element | null {
  const { tts } = useApp();
  if (tts.error === null) return null;
  return <ModuleNotice message={tts.error} onDismiss={clearTtsError} />;
}

function ActiveModule(): React.JSX.Element {
  const { module, activeChatId, activeSessionKey } = useApp();

  // Group chats opened from `chat`-kind cards render in a dedicated
  // single-pane view; the key resets the view when switching chats.
  if (module === "group-chat" && activeChatId !== null) {
    return <GroupChatModule key={activeChatId} chatId={activeChatId} />;
  }

  // Agent sessions opened from a chat avatar render in a dedicated single-pane
  // view; the key resets the view (and its live binding) when switching.
  if (module === "agent-session" && activeSessionKey !== null) {
    const target = parseSessionKey(activeSessionKey);
    if (target) {
      return (
        <AgentSessionModule
          key={activeSessionKey}
          employeeId={target.employeeId}
          chatId={target.chatId}
          cronJobId={target.cronJobId}
        />
      );
    }
  }

  // Mini apps are rendered by the persistent `MiniAppModule` host (so their
  // pages are never unmounted); the shell still uses the `single` layout here.
  if (module === "miniapp") return <></>;

  // The work-status board has its own persistent host (`WorkStatusHost`) for the
  // same reason: it must not be unmounted on a module switch.
  if (module === "work-status") return <></>;

  const View = MODULE_VIEWS[module];
  if (View) return <View />;
  return <ChatModule />;
}
