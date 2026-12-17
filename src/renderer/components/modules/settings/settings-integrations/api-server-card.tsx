import { API_SERVER_DEFAULT_LISTEN } from "@shared/constants/api-server";
import { t } from "@shared/l10n";
import type { ApiServerState } from "@shared/types";
import { useEffect, useState } from "react";
import { cls } from "reactutils";
import { Button } from "../../../button";
import { Field } from "../../../field";
import { Input } from "../../../input";
import { Modal } from "../../../modal";
import { PasswordField } from "../../../password-field";
import { Toggle } from "../../../toggle";
import "./api-server-card.css";

/**
 * Settings › Integrations: the local HTTP API server.
 *
 * The token never enters this component: the state carries a masked hint, and
 * copying / regenerating happen in main (mirroring a provider's API key).
 */
export function ApiServerCard(): React.JSX.Element {
  const [state, setState] = useState<ApiServerState | null>(null);
  const [listenDraft, setListenDraft] = useState(API_SERVER_DEFAULT_LISTEN);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);

  const applyState = (next: ApiServerState): void => {
    setState(next);
    setListenDraft(next.listen);
  };

  useEffect(() => {
    let cancelled = false;
    void imb.apiServer
      .getState()
      .then((next) => {
        if (!cancelled) applyState(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function run(task: () => Promise<ApiServerState>): Promise<void> {
    setPending(true);
    setError(null);
    try {
      applyState(await task());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  const commitListen = (): void => {
    const next = listenDraft.trim();
    if (state === null || next === state.listen) return;
    void run(async () => {
      try {
        return await imb.apiServer.setConfig({ listen: next });
      } catch (err) {
        setListenDraft(state.listen);
        throw err;
      }
    });
  };

  const copy = async (): Promise<void> => {
    try {
      await imb.apiServer.copyToken();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const status = state?.status ?? "disabled";
  const origin = state?.origin ?? `http://${API_SERVER_DEFAULT_LISTEN}`;

  return (
    <section className="imb-integration-card imb-api-server-card">
      <div className="imb-integration-head">
        <div className="imb-integration-title">
          <span className="imb-integration-name">{t("HTTP API")}</span>
          <span
            className={cls(
              "imb-integration-status",
              status === "listening" && "imb-is-connected",
              status === "error" && "imb-is-error",
            )}
          >
            {status === "listening"
              ? t("Listening")
              : status === "error"
                ? t("Error")
                : t("Disabled")}
          </span>
        </div>
        <div className="imb-integration-controls">
          <Toggle
            checked={state?.enabled ?? false}
            disabled={pending || state === null}
            label={t("HTTP API")}
            onChange={(enabled) =>
              void run(() => imb.apiServer.setConfig({ enabled }))
            }
          />
        </div>
      </div>
      <p className="imb-integration-desc">
        {t(
          "Manage conversations from scripts and mini apps over a local HTTP API protected by a bearer token.",
        )}
      </p>

      {status === "listening" && state?.origin && (
        <p className="imb-integration-detail">
          {t("Listening on ${origin}/api/v1", { origin: state.origin })}
        </p>
      )}
      {status === "error" && state?.error && (
        <p className="imb-integration-detail imb-is-error">{state.error}</p>
      )}
      {error && <p className="imb-integration-detail imb-is-error">{error}</p>}

      <Field
        label={t("Listen address")}
        htmlFor="api-server-listen"
        hint={t(
          "Loopback only by default. Use 0.0.0.0 to let other machines on your network reach it — plain HTTP, so put it behind a tunnel or firewall.",
        )}
      >
        <Input
          id="api-server-listen"
          value={listenDraft}
          mono
          spellCheck={false}
          disabled={pending || state === null}
          onChange={(event) => setListenDraft(event.target.value)}
          onBlur={commitListen}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitListen();
          }}
        />
      </Field>

      <Field
        label={t("Bearer token")}
        hint={t(
          "Send it as “Authorization: Bearer <token>”. Regenerating it stops every script and mini app using the current one.",
        )}
      >
        <div className="imb-api-server-token">
          <PasswordField
            value={state?.tokenHint ?? ""}
            placeholder={t("No token yet")}
            onCopy={copy}
            disabled={pending || !state?.tokenHint}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={pending || state === null}
            onClick={() => setConfirmRotate(true)}
          >
            {t("Regenerate")}
          </Button>
        </div>
      </Field>

      <Field
        label={t("Example")}
        hint={
          state?.configPath === undefined
            ? undefined
            : t("Config file: ${path}", { path: state.configPath })
        }
      >
        <code className="imb-api-server-example">
          {`curl -H "Authorization: Bearer <token>" ${origin}/api/v1/chats`}
        </code>
      </Field>

      <Modal
        open={confirmRotate}
        onClose={() => setConfirmRotate(false)}
        title={t("Regenerate token?")}
        actions={
          <>
            <Button variant="secondary" onClick={() => setConfirmRotate(false)}>
              {t("Cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmRotate(false);
                void run(() => imb.apiServer.regenerateToken());
              }}
            >
              {t("Regenerate")}
            </Button>
          </>
        }
      >
        <p className="imb-api-server-confirm">
          {t(
            "Every script and mini app holding the current token will stop working.",
          )}
        </p>
      </Modal>
    </section>
  );
}
