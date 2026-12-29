import { workspaceAreaProps } from "../lib/workspaceFocus";
import { Outlet, createFileRoute, useLocation, useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { T, useGT, useMessages, Var } from "gt-react";
import { ExternalLinkIcon, Minimize2Icon, RotateCcwIcon, XIcon } from "lucide-react";
import { Button } from "../components/ui/button";
import { PortalContainerContext } from "../components/ui/portal-container";
import { SharedTooltipProvider, SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useSettingsRestore } from "../components/settings/SettingsPanels";
import { useCloseAppModal } from "../components/sidebar/mainAppLocation";
import { OwnerWindowContext } from "../lib/ownerWindow";
import {
  closeSettingsPopout,
  openSettingsPopout,
  revealSettingsPopout,
  settingsPopoutSupported,
  useSettingsPopout,
  useSettingsPopoutOpening,
} from "../settingsPopoutStore";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { SettingsBreadcrumb } from "../components/settings/SettingsBreadcrumb";
import { SettingsSidebarNav } from "../components/settings/SettingsSidebarNav";
import {
  SettingsScopeProvider,
  useSettingsScope,
} from "../components/settings/SettingsScopeContext";
import { useEnvironments } from "../state/environments";
import { SettingsScopeNotice } from "../components/settings/SettingsScopeNotice";
import { SETTINGS_DEVICE_ONLY_PATHS } from "../components/settings/SettingsScopeSentence";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { useRenderedSettingsPathname } from "../components/settings/useRenderedSettingsPathname";
import {
  redirectSettingsEntry,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "../components/settings/settingsScopeNavigation";
import {
  getSettingsSearchTargetScope,
  getThreadAutoSettlementSearchAvailability,
  isSettingsSearchScopeAvailable,
} from "../components/settings/settingsSearch";

function RestoreDeviceDefaultsButton({ onRestored }: { onRestored: () => void }) {
  const { changedSettingLabels, restoreDefaults } = useSettingsRestore(onRestored);
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={changedSettingLabels.length === 0}
      onClick={() => void restoreDefaults()}
    >
      <RotateCcwIcon className="size-3.5" />
      <span className="max-sm:sr-only">
        <T>Restore device defaults</T>
      </span>
    </Button>
  );
}

function SettingsScopeBoundary({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { scope, connectedEnvironments, configPending } = useSettingsScope();
  const { environments } = useEnvironments();
  const gt = useGT();
  const m = useMessages();
  // A pending navigation's hash targets the page still loading, not the one on screen.
  const hash = useLocation({
    select: (location) => (location.pathname === pathname ? location.hash : ""),
  });
  const searchTarget = getSettingsSearchTargetScope(hash);
  const agentFeedbackAvailability = searchTarget?.agentFeedbackOnly
    ? {
        eligibleEnvironmentIds: environments
          .filter(
            (environment) =>
              environment.connection.phase === "connected" &&
              environment.serverConfig?.environment.capabilities.agentFeedback === true,
          )
          .map((environment) => environment.environmentId),
        isTargetAvailable:
          connectedEnvironments.length > 0 &&
          connectedEnvironments.every(
            (environment) =>
              environment.serverConfig?.environment.capabilities.agentFeedback === true,
          ),
      }
    : null;
  const targetAvailability =
    agentFeedbackAvailability ??
    (searchTarget?.requiresThreadAutoSettlement
      ? getThreadAutoSettlementSearchAvailability(environments, scope)
      : null);
  if (
    scope.kind !== "unavailable" &&
    !configPending &&
    searchTarget &&
    targetAvailability &&
    !targetAvailability.isTargetAvailable
  ) {
    return (
      <SettingsScopeNotice
        target="environment"
        targetId={hash}
        eligibleEnvironmentIds={targetAvailability.eligibleEnvironmentIds}
      >
        {targetAvailability.eligibleEnvironmentIds.length > 0
          ? gt`${{ title: m(searchTarget.title) }} requires a supporting environment. Choose one to continue.`
          : gt`${{ title: m(searchTarget.title) }} requires a supporting environment. Connect or update an environment to continue.`}
      </SettingsScopeNotice>
    );
  }
  if (
    scope.kind !== "unavailable" &&
    searchTarget &&
    !isSettingsSearchScopeAvailable(searchTarget.scope, scope.kind)
  ) {
    const target =
      searchTarget.scope === "environment" ||
      searchTarget.scope === "project" ||
      searchTarget.scope === "checkout"
        ? searchTarget.scope
        : "all";
    return (
      <SettingsScopeNotice target={target} targetId={hash}>
        {gt`${{ title: m(searchTarget.title) }} is not available for the selected target. Choose its owning scope to continue.`}
      </SettingsScopeNotice>
    );
  }
  // Scheduled tasks shows disconnected machines itself and must keep an open editor's draft.
  if (
    SETTINGS_DEVICE_ONLY_PATHS.has(pathname) ||
    pathname === "/settings/projects" ||
    pathname === "/settings/scheduled-tasks"
  ) {
    return children;
  }
  if (scope.kind === "unavailable")
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{scope.message}</p>
      </SettingsPageContainer>
    );
  if (scope.kind === "environment" && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  if (scope.kind === "environment" && connectedEnvironments.length === 0) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          <T>
            Reconnect <Var>{scope.label}</Var> to change its settings.
          </T>
        </p>
      </SettingsPageContainer>
    );
  }
  return children;
}

function SettingsContentLayout() {
  const gt = useGT();
  const closeAppModal = useCloseAppModal();
  const popout = useSettingsPopout();
  const popoutOpening = useSettingsPopoutOpening();
  const [docked, setDocked] = useState(!settingsPopoutSupported);
  const contentArea = workspaceAreaProps("settings", 1, gt`Settings content`);
  const navPathname = useLocation({ select: (location) => location.pathname });
  const locationHref = useLocation({ select: (location) => location.href });
  const pathname = useRenderedSettingsPathname();
  const { search, environment } = useSettingsScope();
  const contentScopeKey =
    pathname === "/settings/diagnostics" ||
    pathname === "/settings/providers" ||
    pathname === "/settings/tools"
      ? environment?.environmentId
      : JSON.stringify(search);
  const [restoreSignal, setRestoreSignal] = useState(0);

  const openInitialPopout = useEffectEvent(() =>
    openSettingsPopout(gt`Settings`, () => {
      void closeAppModal();
    }),
  );
  const closePopoutFromKeyboard = useEffectEvent(() => {
    const focused = popout?.window.document.activeElement;
    if (focused instanceof HTMLElement && focused.matches("input, textarea, [contenteditable]")) {
      focused.blur();
    }
    closeSettingsPopout();
    void closeAppModal();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens Settings directly in a separate native desktop window by default and closes it on unmount
  useEffect(() => {
    if (!settingsPopoutSupported) return;
    let cancelled = false;
    void openInitialPopout().then((opened) => {
      if (!cancelled && !opened) setDocked(true);
    });
    return () => {
      cancelled = true;
      closeSettingsPopout();
    };
  }, []);

  const lastLocationHrefRef = useRef(locationHref);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- brings an already-open Settings popout above the main window when main-window navigation targets a settings route
  useEffect(() => {
    if (lastLocationHrefRef.current === locationHref) return;
    lastLocationHrefRef.current = locationHref;
    if (!popout || popout.window.document.hasFocus()) return;
    revealSettingsPopout();
  }, [popout, locationHref]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the separate Settings window on Escape when no nested popup or capture field owns the key
  useEffect(() => {
    if (!popout) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key !== "Escape"
      ) {
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-keybinding-capture]")
      ) {
        return;
      }
      if (
        popout.popups.querySelector(
          '[data-slot="dialog-popup"], [data-slot="alert-dialog-popup"], [data-slot="select-popup"], [data-slot="menu-popup"], [data-slot="popover-popup"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      closePopoutFromKeyboard();
    };
    popout.window.addEventListener("keydown", onKeyDown);
    return () => popout.window.removeEventListener("keydown", onKeyDown);
  }, [popout]);

  const body = (
    <div className="relative flex min-h-0 flex-1" data-settings-popout-shell="">
      <SettingsSidebarNav pathname={navPathname} />
      <div {...contentArea} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header
          data-app-modal-drag-handle={popout ? undefined : ""}
          className={
            popout
              ? "drag-region flex h-12 shrink-0 items-center gap-3 border-b ps-5 pe-2 select-none"
              : "flex h-12 shrink-0 cursor-grab items-center gap-3 border-b ps-5 pe-2 select-none active:cursor-grabbing"
          }
        >
          <SettingsBreadcrumb pathname={pathname} />
          <div className="ms-auto flex shrink-0 items-center gap-1">
            {pathname === "/settings/general" ? (
              <RestoreDeviceDefaultsButton
                onRestored={() => setRestoreSignal((value) => value + 1)}
              />
            ) : null}
            {settingsPopoutSupported ? (
              popout ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      aria-label={gt`Dock to main window`}
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => {
                        setDocked(true);
                        closeSettingsPopout();
                      }}
                    >
                      <Minimize2Icon />
                    </Button>
                  }
                  label={gt`Dock to main window`}
                  side="bottom"
                />
              ) : (
                <SharedTooltipTrigger
                  render={
                    <Button
                      aria-label={gt`Open in separate window`}
                      size="icon-sm"
                      variant="ghost"
                      onClick={() => {
                        setDocked(false);
                        void openSettingsPopout(gt`Settings`, () => {
                          void closeAppModal();
                        }).then((opened) => {
                          if (!opened) setDocked(true);
                        });
                      }}
                    >
                      <ExternalLinkIcon />
                    </Button>
                  }
                  label={gt`Open in separate window`}
                  side="bottom"
                />
              )
            ) : null}
            {popout ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    aria-label={gt`Close`}
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => {
                      closeSettingsPopout();
                      void closeAppModal();
                    }}
                  >
                    <XIcon />
                  </Button>
                }
                label={
                  <>
                    <T>Close (Esc)</T>
                  </>
                }
                side="bottom"
              />
            ) : (
              <AppRouteModalClose />
            )}
          </div>
        </header>
        <div key={`${contentScopeKey}:${restoreSignal}`} className="min-h-0 flex flex-1 flex-col">
          <SettingsScopeBoundary pathname={pathname}>
            <Outlet />
          </SettingsScopeBoundary>
        </div>
      </div>
    </div>
  );

  if (popout) {
    return createPortal(
      <OwnerWindowContext value={popout.window}>
        <PortalContainerContext value={popout.popups}>
          <SharedTooltipProvider>
            <div className="flex h-dvh w-full min-h-0 min-w-0 flex-col overflow-hidden bg-background text-foreground">
              {body}
            </div>
          </SharedTooltipProvider>
        </PortalContainerContext>
      </OwnerWindowContext>,
      popout.content,
    );
  }

  if (settingsPopoutSupported && (!docked || popoutOpening)) {
    return null;
  }

  return <AppRouteModal label={gt`Settings`}>{body}</AppRouteModal>;
}

function SettingsRouteLayout() {
  const rawSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const pathname = useRenderedSettingsPathname();
  return (
    <SettingsScopeProvider
      search={rawSearch}
      singleEnvironment={
        pathname === "/settings/providers" ||
        pathname === "/settings/secrets" ||
        pathname === "/settings/tools"
      }
      deviceOnly={SETTINGS_DEVICE_ONLY_PATHS.has(pathname)}
      onChange={(next) => {
        // Send every axis so retain middleware recognizes "all" as an explicit target.
        void navigate({
          // Read at call time: subscribing would hand every scope consumer a new context value on
          // each click. A pending navigation's target wins over the page still on screen.
          to: router.state.location.pathname,
          search: () => ({
            project: next.project,
            machine: next.machine,
            checkout: next.checkout,
          }),
          hash: "",
          resetScroll: false,
        });
      }}
    >
      <SettingsContentLayout />
    </SettingsScopeProvider>
  );
}

export const Route = createFileRoute("/_chat/settings")({
  validateSearch: validateSettingsRouteSearch,
  search: { middlewares: [retainSettingsScope] },
  beforeLoad: redirectSettingsEntry,
  component: SettingsRouteLayout,
});
