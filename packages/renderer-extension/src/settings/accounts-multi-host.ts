import { resolveRemotePeerColor } from "@codexhost/shared-contracts";

import type { AccountUsageDisplay } from "./accounts-usage.js";
import type {
  AccountsHostOfflineState,
  AccountsHostPanelHandle,
  AccountsHostSummary,
  AccountsHostsSource,
  AccountsSettingsPageOptions,
  MountAccountsHostPanelFn,
  RendererCodexAccountClient,
} from "./accounts-page.js";
import type { RendererConnectionDiagnostics } from "./connections-page.js";
import { RendererSettingsPageScope, type RendererSettingsPageMountContext } from "./core.js";
import { createRendererSettingsIcon } from "./icons.js";
import type { RendererSettingsMessages } from "./localization.js";

const ALL_HOSTS_TAB_ID = "__all__";
const LOCAL_HOST_ID = "local";
const REMOTE_PEERS_SERVER_CHANGED_EVENT = "codexhost:remote-peers-server-changed";
const REMOTE_PEERS_UPDATED_EVENT = "codexhost:remote-peers-updated";
const cachedHostsByDocument = new WeakMap<
  Document,
  { readonly localHostName?: string; readonly peers: readonly AccountsHostSummary[] }
>();

function hostOfflineStateFor(
  host: AccountsHostSummary | undefined,
): AccountsHostOfflineState | undefined {
  if (!host || host.hostId === LOCAL_HOST_ID) return undefined;
  if (host.state === undefined || host.state === "connected") return undefined;
  const normalized: AccountsHostOfflineState["state"] =
    host.state === "connecting"
      ? "connecting"
      : host.state === "auth-error"
        ? "auth-error"
        : "offline";
  return {
    state: normalized,
    ...(host.lastError ? { lastError: host.lastError } : {}),
  };
}

function hostStatusBadgeText(
  state: AccountsHostOfflineState["state"],
  messages: RendererSettingsMessages,
): string {
  if (state === "connecting") return messages.accountHostConnecting;
  if (state === "auth-error") return messages.accountHostAuthError;
  return messages.accountHostOffline;
}

export function mountMultiHostAccountsPage(
  context: RendererSettingsPageMountContext,
  messages: RendererSettingsMessages,
  getLocalClient: () => RendererCodexAccountClient | null,
  getLocalDiagnostics: () => RendererConnectionDiagnostics | null,
  hostsSource: AccountsHostsSource,
  mountHostPanel: MountAccountsHostPanelFn,
  options?: AccountsSettingsPageOptions,
): () => void {
  const document = context.content.ownerDocument;
  const win = document.defaultView;

  const header = document.createElement("div");
  header.className = "settings-account-header";
  const copy = document.createElement("div");
  const heading = document.createElement("h1");
  heading.className = "settings-section-label";
  heading.textContent = messages.pageLabels.accounts;
  const description = document.createElement("p");
  description.className = "settings-page-description";
  description.textContent = messages.accountsDescription;
  copy.append(heading, description);
  header.append(copy);

  const hostTabs = document.createElement("div");
  hostTabs.className = "settings-account-host-tabs";
  hostTabs.setAttribute("role", "tablist");
  hostTabs.setAttribute("aria-label", messages.accountHostsLabel);
  hostTabs.hidden = true;

  const bodyHost = document.createElement("div");
  bodyHost.className = "settings-account-host-body";

  context.content.append(header, hostTabs, bodyHost);

  const cachedHosts = cachedHostsByDocument.get(document);
  let localHostLabel = cachedHosts?.localHostName || messages.accountHostLocal;
  let remotePeers: readonly AccountsHostSummary[] = cachedHosts?.peers ?? [];
  let selectedTab: string = remotePeers.length > 0 ? ALL_HOSTS_TAB_ID : LOCAL_HOST_ID;
  let userSelectedTab = false;
  let hideEmails = false;
  let searchQuery = "";
  let usageDisplay: AccountUsageDisplay = "remaining";

  interface MountedView {
    dispose(): void;
  }
  let activeView: MountedView | null = null;
  let mountedSignature = "";
  let hostListGeneration = 0;

  const allHosts = (): AccountsHostSummary[] => [
    { hostId: LOCAL_HOST_ID, label: localHostLabel, state: "connected" },
    ...remotePeers,
  ];

  const computeViewSignature = (): string => {
    if (selectedTab === ALL_HOSTS_TAB_ID) {
      return `all::${allHosts()
        .map((h) => `${h.hostId}:${h.state ?? "connected"}`)
        .join("|")}`;
    }
    const target = allHosts().find((h) => h.hostId === selectedTab);
    return `single::${selectedTab}:${target?.state ?? "connected"}`;
  };

  const renderHostTabs = (): void => {
    hostTabs.hidden = remotePeers.length === 0;
    if (remotePeers.length === 0) {
      hostTabs.replaceChildren();
      return;
    }

    const tabs: HTMLElement[] = [];

    const makeTab = (
      id: string,
      label: string,
      opts?: { color?: string; state?: AccountsHostSummary["state"]; isRemote?: boolean },
    ): HTMLButtonElement => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.className = "settings-account-host-tab";
      btn.dataset.accountsHostTab = id;
      const active = selectedTab === id;
      btn.setAttribute("aria-selected", String(active));
      if (opts?.isRemote) {
        const dot = document.createElement("span");
        dot.className = "settings-account-host-dot";
        dot.dataset.color = resolveRemotePeerColor(id, opts.color);
        dot.dataset.state = opts.state ?? "offline";
        dot.setAttribute("aria-hidden", "true");
        btn.append(dot);
      }
      const text = document.createElement("span");
      text.className = "settings-account-host-tab__label";
      text.textContent = label;
      btn.append(text);
      if (opts?.isRemote && opts.state && opts.state !== "connected") {
        const offlineState = hostOfflineStateFor({
          hostId: id,
          label,
          state: opts.state,
        });
        if (offlineState) {
          const tag = document.createElement("span");
          tag.className = "settings-account-host-tab__state";
          tag.textContent = hostStatusBadgeText(offlineState.state, messages);
          btn.append(tag);
        }
      }
      btn.addEventListener("click", () => {
        if (selectedTab === id) return;
        userSelectedTab = true;
        selectedTab = id;
        renderHostTabs();
        syncMountedView();
      });
      return btn;
    };

    tabs.push(makeTab(ALL_HOSTS_TAB_ID, messages.accountHostAll));
    tabs.push(makeTab(LOCAL_HOST_ID, localHostLabel));
    for (const peer of remotePeers) {
      tabs.push(
        makeTab(peer.hostId, peer.label, {
          ...(peer.color ? { color: peer.color } : {}),
          ...(peer.state ? { state: peer.state } : {}),
          isRemote: true,
        }),
      );
    }
    hostTabs.replaceChildren(...tabs);
  };

  const mountAllHostsView = (): MountedView => {
    const viewScope = new RendererSettingsPageScope();
    const toolbar = document.createElement("div");
    toolbar.className = "settings-account-toolbar";

    const connected = document.createElement("div");
    connected.className = "settings-account-count";
    const connectedLabel = document.createElement("span");
    connectedLabel.textContent = messages.accountConnected;
    const connectedCount = document.createElement("span");
    connected.append(connectedLabel, connectedCount);

    const privacyToggle = document.createElement("button");
    privacyToggle.type = "button";
    privacyToggle.className = "settings-icon-button settings-account-privacy-toggle";
    const updatePrivacyToggle = (): void => {
      const label = hideEmails ? messages.accountEmailsShow : messages.accountEmailsHide;
      privacyToggle.title = label;
      privacyToggle.setAttribute("aria-label", label);
      privacyToggle.setAttribute("aria-pressed", String(hideEmails));
      privacyToggle.replaceChildren(createRendererSettingsIcon(hideEmails ? "eye-off" : "eye", 15));
    };
    updatePrivacyToggle();

    const searchWrapper = document.createElement("label");
    searchWrapper.className = "settings-account-search";
    const search = document.createElement("input");
    search.type = "search";
    search.name = "account-search";
    search.autocomplete = "off";
    search.spellcheck = false;
    search.value = searchQuery;
    search.placeholder = messages.accountSearch;
    search.setAttribute("aria-label", messages.accountSearch);
    searchWrapper.append(createRendererSettingsIcon("search", 15), search);

    const displayControls = document.createElement("div");
    displayControls.className = "settings-account-display-controls";
    displayControls.setAttribute("role", "group");
    displayControls.setAttribute("aria-label", messages.accountCreditsRemainingQuota);
    const displayButtons = new Map<AccountUsageDisplay, HTMLButtonElement>();
    for (const display of ["used", "remaining"] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent =
        display === "used" ? messages.accountCreditsUsed : messages.accountCreditsRemaining;
      button.setAttribute("aria-pressed", String(display === usageDisplay));
      button.addEventListener("click", () => {
        usageDisplay = display;
        for (const [key, btn] of displayButtons) {
          btn.setAttribute("aria-pressed", String(key === usageDisplay));
        }
        for (const entry of mountedPanels) entry.panel.rerender();
      });
      displayButtons.set(display, button);
      displayControls.append(button);
    }

    const refreshAll = document.createElement("button");
    refreshAll.type = "button";
    refreshAll.className = "settings-icon-button";
    refreshAll.title = messages.accountCreditsRefresh;
    refreshAll.setAttribute("aria-label", messages.accountCreditsRefresh);
    refreshAll.append(createRendererSettingsIcon("refresh", 15));

    const toolbarRight = document.createElement("div");
    toolbarRight.className = "settings-account-toolbar__right";
    toolbarRight.append(displayControls, refreshAll);
    toolbar.append(connected, privacyToggle, searchWrapper, toolbarRight);

    const sectionsContainer = document.createElement("div");
    sectionsContainer.className = "settings-account-host-sections";

    bodyHost.replaceChildren(toolbar, sectionsContainer);

    const mountedPanels: {
      readonly host: AccountsHostSummary;
      readonly panel: AccountsHostPanelHandle;
      readonly countEl: HTMLSpanElement;
      readonly addBtn: HTMLButtonElement;
      readonly nameBtn: HTMLButtonElement;
    }[] = [];

    const updateAggregatedHeader = (): void => {
      let total = 0;
      let anyLoading = false;
      let anyRefreshing = false;
      let anyRefreshable = false;
      for (const entry of mountedPanels) {
        const summary = entry.panel.getSummary();
        total += summary.totalCount;
        if (summary.loading) anyLoading = true;
        if (summary.refreshing) anyRefreshing = true;
        if (summary.canRefresh) anyRefreshable = true;
        entry.countEl.textContent =
          summary.totalCount === 0 && summary.loading ? "…" : String(summary.totalCount);
        entry.addBtn.hidden = !summary.canAddAccount;
      }
      connectedCount.textContent = total === 0 && anyLoading ? "…" : String(total);
      refreshAll.disabled = !anyRefreshable || anyRefreshing;
      refreshAll.dataset.loading = String(anyRefreshing);
    };

    const hosts = allHosts();
    for (const host of hosts) {
      const section = document.createElement("section");
      section.className = "settings-account-host-section";
      section.dataset.accountsHostSection = host.hostId;

      const sectionHeader = document.createElement("div");
      sectionHeader.className = "settings-account-host-section__header";

      const titleGroup = document.createElement("div");
      titleGroup.className = "settings-account-host-section__title-group";

      if (host.hostId !== LOCAL_HOST_ID) {
        const dot = document.createElement("span");
        dot.className = "settings-account-host-dot";
        dot.dataset.color = resolveRemotePeerColor(host.hostId, host.color);
        dot.dataset.state = host.state ?? "offline";
        dot.setAttribute("aria-hidden", "true");
        titleGroup.append(dot);
      }

      const nameBtn = document.createElement("button");
      nameBtn.type = "button";
      nameBtn.className = "settings-account-host-section__name";
      nameBtn.textContent = host.label;
      nameBtn.addEventListener("click", () => {
        userSelectedTab = true;
        selectedTab = host.hostId;
        renderHostTabs();
        syncMountedView();
      });
      titleGroup.append(nameBtn);

      const offlineState = hostOfflineStateFor(host);
      if (offlineState) {
        const badge = document.createElement("span");
        badge.className = "settings-account-host-badge";
        badge.dataset.state = offlineState.state;
        badge.textContent = hostStatusBadgeText(offlineState.state, messages);
        titleGroup.append(badge);
      }

      const countEl = document.createElement("span");
      countEl.className = "settings-account-host-section__count";
      titleGroup.append(countEl);

      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "settings-account-add-btn settings-account-add-btn--compact";
      addBtn.dataset.accountsAction = "add-account";
      addBtn.dataset.accountsHost = host.hostId;
      addBtn.setAttribute("aria-haspopup", "dialog");
      addBtn.hidden = true;
      addBtn.append(createRendererSettingsIcon("add", 13), messages.harnessAuth.addAccount);

      sectionHeader.append(titleGroup, addBtn);

      const panelContent = document.createElement("div");
      panelContent.className = "settings-account-host-section__body";
      section.append(sectionHeader, panelContent);
      sectionsContainer.append(section);

      const panelScope = new RendererSettingsPageScope();
      const onParentAbort = (): void => panelScope.dispose();
      viewScope.signal.addEventListener("abort", onParentAbort, { once: true });

      const isLocal = host.hostId === LOCAL_HOST_ID;
      const panel = mountHostPanel(
        {
          content: panelContent,
          signal: panelScope.signal,
          runLatest: (operation, handlers) => panelScope.runLatest(operation, handlers),
          ...(context.navigateToPage ? { navigateToPage: context.navigateToPage } : {}),
        },
        {
          hostId: host.hostId,
          includeHeader: false,
          getClient: isLocal ? getLocalClient : () => hostsSource.getClient(host.hostId),
          getDiagnostics: isLocal
            ? getLocalDiagnostics
            : () => hostsSource.getDiagnostics(host.hostId),
          ...(offlineState ? { offlineState } : {}),
          ...(isLocal && options?.onCodexLiveAccountMutated
            ? { onCodexLiveAccountMutated: options.onCodexLiveAccountMutated }
            : {}),
          sharedControls: {
            getQuery: () => searchQuery,
            getHideEmails: () => hideEmails,
            getUsageDisplay: () => usageDisplay,
            onStateChange: updateAggregatedHeader,
          },
        },
      );

      addBtn.addEventListener("click", () => {
        panel.openAddAccount();
      });

      mountedPanels.push({ host, panel, countEl, addBtn, nameBtn });
    }

    privacyToggle.addEventListener("click", () => {
      hideEmails = !hideEmails;
      updatePrivacyToggle();
      for (const entry of mountedPanels) entry.panel.rerender();
    });

    search.addEventListener("input", () => {
      searchQuery = search.value;
      for (const entry of mountedPanels) entry.panel.rerender();
    });

    refreshAll.addEventListener("click", () => {
      for (const entry of mountedPanels) entry.panel.refresh();
    });

    updateAggregatedHeader();

    return {
      dispose() {
        viewScope.dispose();
        for (const entry of mountedPanels) {
          try {
            entry.panel.dispose();
          } catch {
            // Do not block teardown.
          }
        }
      },
    };
  };

  const mountSingleHostView = (hostId: string): MountedView => {
    const viewScope = new RendererSettingsPageScope();
    const container = document.createElement("div");
    container.className = "settings-account-single-host";
    bodyHost.replaceChildren(container);

    const target = allHosts().find((h) => h.hostId === hostId);
    const offlineState = hostOfflineStateFor(target);
    const isLocal = hostId === LOCAL_HOST_ID;

    const panel = mountHostPanel(
      {
        content: container,
        signal: viewScope.signal,
        runLatest: (operation, handlers) => viewScope.runLatest(operation, handlers),
        ...(context.navigateToPage ? { navigateToPage: context.navigateToPage } : {}),
      },
      {
        hostId,
        includeHeader: false,
        getClient: isLocal ? getLocalClient : () => hostsSource.getClient(hostId),
        getDiagnostics: isLocal ? getLocalDiagnostics : () => hostsSource.getDiagnostics(hostId),
        ...(offlineState ? { offlineState } : {}),
        ...(isLocal && options?.onCodexLiveAccountMutated
          ? { onCodexLiveAccountMutated: options.onCodexLiveAccountMutated }
          : {}),
        initialUiState: {
          query: searchQuery,
          hideEmails,
          usageDisplay,
          onUiStateChange: (next) => {
            searchQuery = next.query;
            hideEmails = next.hideEmails;
            usageDisplay = next.usageDisplay;
          },
        },
      },
    );

    return {
      dispose() {
        viewScope.dispose();
        panel.dispose();
      },
    };
  };

  const syncMountedView = (): void => {
    if (context.signal.aborted) return;
    const nextSignature = computeViewSignature();
    if (nextSignature === mountedSignature && activeView) {
      // Update section labels in place when only a host display name changed.
      const labelsById = new Map(allHosts().map((h) => [h.hostId, h.label]));
      for (const section of bodyHost.querySelectorAll<HTMLElement>(
        "[data-accounts-host-section]",
      )) {
        const id = section.dataset.accountsHostSection;
        const label = id ? labelsById.get(id) : undefined;
        const nameEl = section.querySelector<HTMLElement>(".settings-account-host-section__name");
        if (label && nameEl && nameEl.textContent !== label) {
          nameEl.textContent = label;
        }
      }
      return;
    }
    activeView?.dispose();
    activeView = null;
    mountedSignature = nextSignature;
    activeView =
      selectedTab === ALL_HOSTS_TAB_ID ? mountAllHostsView() : mountSingleHostView(selectedTab);
  };

  const refreshHosts = (): void => {
    if (context.signal.aborted) return;
    const generation = ++hostListGeneration;
    void hostsSource
      .listHosts(context.signal)
      .then((result) => {
        if (context.signal.aborted || generation !== hostListGeneration) return;
        cachedHostsByDocument.set(document, result);
        localHostLabel = result.localHostName || messages.accountHostLocal;
        remotePeers = result.peers;

        if (remotePeers.length === 0) {
          selectedTab = LOCAL_HOST_ID;
        } else if (!userSelectedTab && selectedTab === LOCAL_HOST_ID) {
          selectedTab = ALL_HOSTS_TAB_ID;
        } else if (
          selectedTab !== ALL_HOSTS_TAB_ID &&
          selectedTab !== LOCAL_HOST_ID &&
          !remotePeers.some((peer) => peer.hostId === selectedTab)
        ) {
          selectedTab = ALL_HOSTS_TAB_ID;
        }

        renderHostTabs();
        syncMountedView();
      })
      .catch(() => {
        // Keep local accounts usable if peer discovery fails.
      });
  };

  // Mount local immediately so initial paint never waits on remote peer discovery.
  renderHostTabs();
  syncMountedView();
  refreshHosts();

  const onPeersChanged = (): void => {
    refreshHosts();
  };
  win?.addEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onPeersChanged);
  win?.addEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersChanged);

  return () => {
    win?.removeEventListener(REMOTE_PEERS_SERVER_CHANGED_EVENT, onPeersChanged);
    win?.removeEventListener(REMOTE_PEERS_UPDATED_EVENT, onPeersChanged);
    activeView?.dispose();
    activeView = null;
  };
}
