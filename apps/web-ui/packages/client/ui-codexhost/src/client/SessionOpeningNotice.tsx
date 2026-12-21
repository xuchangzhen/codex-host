/** ID resolution remains visible and retryable without hiding the conversation shell. */
import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { IconCloseOutlineRegular, usePortalContainer } from "@deepseek-ai/dsh-client-ui-primitives";
import { detectUserErrorLocale, formatUserActionableError } from "@codexhost/shared-contracts";
import type { UiWorkspace } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { isMainViewCoveredByPanel } from "./shell-badge.ts";
import css from "./HostConnectionStatus.module.css";
import overlayCss from "./SessionOpeningNotice.module.css";

type NavigationOpening = Pick<UiWorkspace, "opening" | "retryOpening"> & {
  readonly dismissOpening?: () => void;
};
type OpeningState = ReturnType<UiWorkspace["opening"]["getSnapshot"]>;

/**
 * Whether the frame-wide opening notice is shown while a main panel hides the Conversation
 * that hosts `conversation.header.notice`.
 */
export function shouldShowOverlayOpeningNotice(
  activePanelId: string | null,
  state: OpeningState["state"],
): boolean {
  return isMainViewCoveredByPanel(activePanelId) && state !== "idle";
}

function OpeningNoticeContent({
  opening,
  retry,
  dismiss,
  t,
}: {
  opening: OpeningState;
  retry: () => void;
  dismiss?: (() => void) | undefined;
} & PropsLocale<"codexhostImport">) {
  if (opening.state === "idle") return null;
  const locale = detectUserErrorLocale(t("opening.error"));
  const detailMessage =
    opening.state === "error" ? formatUserActionableError(opening.message, { locale }) : undefined;
  return (
    <>
      <div className={css.copy}>
        <span>{t(opening.state === "loading" ? "opening.loading" : "opening.error")}</span>
        <span className={css.detail}>{opening.sessionId}</span>
        {detailMessage !== undefined ? <span className={css.detail}>{detailMessage}</span> : null}
      </div>
      {opening.state === "error" ? (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <button type="button" className={css.retry} onClick={retry}>
            {t("connection.retry")}
          </button>
          {dismiss ? (
            <button type="button" className={css.retry} aria-label={t("close")} onClick={dismiss}>
              <IconCloseOutlineRegular size={13} />
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

export function SessionOpeningNotice({
  navigation,
  t,
}: {
  navigation: NavigationOpening;
} & PropsLocale<"codexhostImport">) {
  const opening = useSyncExternalStore(
    navigation.opening.subscribe,
    navigation.opening.getSnapshot,
  );
  if (opening.state === "idle") return null;
  return (
    <div
      className={css.status}
      role={opening.state === "error" ? "alert" : "status"}
      data-session-opening={opening.state}
    >
      <OpeningNoticeContent
        opening={opening}
        retry={() => navigation.retryOpening()}
        dismiss={navigation.dismissOpening}
        t={t}
      />
    </div>
  );
}

/**
 * Frame-wide counterpart while a main panel covers the Conversation, so opening errors and
 * retries stay visible over covering panels. It keeps its `shell.overlay` slot context but
 * portals into the app portal container so fullscreen right panels cannot stack above it.
 */
export function SessionOpeningOverlayNotice({
  navigation,
  usePanelInfo,
  t,
}: {
  navigation: NavigationOpening;
} & Pick<PropsRuntime<"shell.overlay">, "usePanelInfo"> &
  PropsLocale<"codexhostImport">) {
  const activePanelId = usePanelInfo((info) => info.activePanelId);
  const portalContainer = usePortalContainer();
  const opening = useSyncExternalStore(
    navigation.opening.subscribe,
    navigation.opening.getSnapshot,
  );
  if (!shouldShowOverlayOpeningNotice(activePanelId, opening.state)) return null;
  return createPortal(
    <div className={overlayCss.anchor} data-session-opening-overlay={opening.state}>
      <div
        className={overlayCss.card}
        role={opening.state === "error" ? "alert" : "status"}
        data-session-opening={opening.state}
      >
        <OpeningNoticeContent
          opening={opening}
          retry={() => navigation.retryOpening()}
          dismiss={navigation.dismissOpening}
          t={t}
        />
      </div>
    </div>,
    portalContainer,
  );
}
