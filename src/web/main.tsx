import { createRoot } from "react-dom/client";
import { ExternalCatalogProvider } from "./external-catalog.js";
import { useResource, useRoute } from "./api.js";
import { Banks } from "./banks.js";
import { Observe } from "./observe.js";
import { Results } from "./results.js";
import { Settings } from "./settings.js";
import { Setup } from "./setup.js";
import { ErrorNotice } from "./ui.js";
import "./styles.css";
import { AppBoundary } from "./error-boundary.js";
import { AppShell } from "./app-shell.js";

function App() {
  const { route, navigation } = useRoute();
  const [pathname = "/run", search = ""] = route.split("?");
  const params = new URLSearchParams(search);
  const resource = useResource("workspace.get", {}, 5000);
  const workspace = resource.data;
  const section = pathname.startsWith("/observe")
    ? "/run"
    : pathname.startsWith("/settings/")
      ? "/settings"
      : pathname;
  return (
    <AppShell
      section={section}
      observing={pathname.startsWith("/observe/")}
      connected={!!workspace && !resource.error}
    >
      <ErrorNotice error={resource.error} />
      <ExternalCatalogProvider key={workspace?.workspaceId}>
        {!workspace ? (
          <div className="loading">Opening your workspace...</div>
        ) : section === "/banks" ? (
          <Banks
            workspace={workspace}
            refresh={resource.refresh}
            selectedBankId={params.get("bank") ?? undefined}
          />
        ) : pathname.startsWith("/observe/") ? (
          <Observe
            key={navigation}
            runId={pathname.slice("/observe/".length)}
            initialAttemptId={params.get("attempt") ?? undefined}
            refreshWorkspace={resource.refresh}
            workspace={workspace}
            initialResultId={params.get("result") ?? undefined}
            initialAssessmentId={params.get("score") ?? undefined}
          />
        ) : section === "/results" ? (
          <Results workspace={workspace} refresh={resource.refresh} />
        ) : section === "/settings" ? (
          <Settings
            workspace={workspace}
            refresh={resource.refresh}
            section={pathname.split("/")[2]}
          />
        ) : (
          <Setup
            key={route}
            workspace={workspace}
            refresh={resource.refresh}
            sourceRunId={params.get("source") ?? undefined}
            blueprintId={params.get("blueprint") ?? undefined}
            copyId={params.get("copy") ?? undefined}
          />
        )}
      </ExternalCatalogProvider>
    </AppShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <AppBoundary>
    <App />
  </AppBoundary>,
);
