/**
 * Lightweight rename modal for both the local Host ("本机") and paired remote Hosts,
 * triggered from sidebar host tabs, the host filter popover, or Remote Access settings.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Button,
  Modal,
  OPEN_HOST_RENAME_EVENT,
  getLocalHostName,
  getLocalHostname,
  useLocalHostName,
  useLocalHostname,
  type HostRenameRequestDetail,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { peerIdFromRemoteHostId } from "@codexhost/shared-contracts/remote-peers";
import { remotePeersApi } from "./api.ts";
import { dispatchRemotePeersUpdated } from "./remote-peers-events.ts";
import css from "./HostRenameModal.module.css";

type Translate = (key: string, params?: Record<string, string | number>) => string;

interface ActiveTarget {
  readonly hostKey: string;
  readonly peerId?: string;
}

export function HostRenameModal({ t }: { t: Translate }): ReactNode {
  const [target, setTarget] = useState<ActiveTarget | null>(null);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const composingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();

  const currentLocalCustomName = useLocalHostName();
  const currentLocalHostname = useLocalHostname();

  useEffect(() => {
    const onOpen = (event: Event): void => {
      const detail = (event as CustomEvent<HostRenameRequestDetail | undefined>).detail;
      if (!detail || typeof detail.hostKey !== "string") return;
      const isLocal = detail.hostKey === "local";
      const peerId = isLocal ? undefined : peerIdFromRemoteHostId(detail.hostKey);
      if (!isLocal && !peerId) return;
      setTarget(isLocal ? { hostKey: "local" } : { hostKey: detail.hostKey, peerId });
      setName(isLocal ? (getLocalHostName() ?? "") : (detail.currentName ?? ""));
      setError(null);
      setSaving(false);
    };
    window.addEventListener(OPEN_HOST_RENAME_EVENT, onOpen);
    return () => {
      window.removeEventListener(OPEN_HOST_RENAME_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [target]);

  if (!target) return null;

  const isLocal = target.hostKey === "local";
  const close = (): void => {
    if (saving) return;
    setTarget(null);
  };

  const commit = async (rawValue: string | null): Promise<void> => {
    const trimmed = rawValue === null ? "" : rawValue.trim();
    if (!isLocal && trimmed.length === 0) {
      setError(t("remotePeers.error.nameRequired"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (isLocal) {
        await remotePeersApi.setLocalName({ name: trimmed.length > 0 ? trimmed : null });
      } else if (target.peerId) {
        await remotePeersApi.update({ peerId: target.peerId, name: trimmed });
      }
      dispatchRemotePeersUpdated();
      setTarget(null);
    } catch (cause) {
      const message = cause instanceof Error && cause.message ? cause.message : String(cause);
      setError(t("remotePeers.actionFailed", { message }));
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (composingRef.current || saving) return;
    void commit(name);
  };

  const localPlaceholder =
    currentLocalHostname ?? getLocalHostname() ?? t("hostRename.localPlaceholder");

  return (
    <Modal
      open
      onClose={close}
      title={isLocal ? t("hostRename.localTitle") : t("hostRename.remoteTitle")}
      size="sm"
    >
      <form className={css.form} onSubmit={handleSubmit}>
        <div className={css.field}>
          <label htmlFor={inputId} className={css.label}>
            {t("remotePeers.field.name")}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className={css.input}
            value={name}
            maxLength={120}
            placeholder={isLocal ? localPlaceholder : t("hostRename.remotePlaceholder")}
            disabled={saving}
            onChange={(event) => {
              setName(event.target.value);
              if (error) setError(null);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
          />
          {isLocal && (
            <p className={css.hint}>
              {currentLocalHostname
                ? t("hostRename.localHintWithHostname", { hostname: currentLocalHostname })
                : t("hostRename.localHint")}
            </p>
          )}
        </div>

        {error !== null && (
          <p className={css.error} role="alert">
            {error}
          </p>
        )}

        <div className={css.footer}>
          {isLocal && currentLocalCustomName !== null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={saving}
              onClick={() => void commit(null)}
            >
              {t("hostRename.resetDefault")}
            </Button>
          )}
          <div className={css.footerActions}>
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={close}>
              {t("cancel")}
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={saving}>
              {saving ? t("remotePeers.saving") : t("remotePeers.save")}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
