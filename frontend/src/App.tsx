import { useMemo, useState, type ReactNode } from "react";
import { AppShell, Sidebar, TopBar, type AppView } from "./components/layout";
import { cn } from "./lib/cn";
import { AgentEditor } from "./components/AgentEditor";
import { MissionEditor } from "./components/MissionEditor";
import { MissionSwitcher } from "./components/MissionSwitcher";
import { FindingsView } from "./components/FindingsView";
import { FactoryDashboard } from "./components/FactoryDashboard";
import { AssetsView } from "./components/AssetsView";
import { WorkOrdersView } from "./components/WorkOrdersView";
import { ReportsView } from "./components/ReportsView";
import { AgentsView } from "./components/AgentsView";
import { ToolsView } from "./components/ToolsView";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useModels } from "./hooks/useModels";
import { useAgents } from "./hooks/useAgents";
import { useMissions } from "./hooks/useMissions";
import { useSelectedMission } from "./hooks/useSelectedMission";
import { useMissionEventStream, useRefreshOnChange } from "./hooks/useMissionEvents";
import { AppNavContext, type AppNav } from "./lib/appNav";
import { useMcpServers } from "./hooks/useMcpServers";
import { useTheme } from "./hooks/useTheme";
import type { AgentWithStatus } from "./types/agent";
import type { Mission } from "./types/mission";

function App() {
  const { models, loading: modelsLoading, error: modelsError } = useModels();
  const {
    agents,
    warnings: agentWarnings,
    loading: agentsLoading,
    error: agentsError,
    refresh: refreshAgents,
    create: createAgent,
    update: updateAgent,
    remove: removeAgent,
  } = useAgents();
  const {
    missions,
    loading: missionsLoading,
    error: missionsError,
    refresh: refreshMissions,
    create: createMission,
    update: updateMission,
    remove: removeMission,
  } = useMissions();
  const { mission, select: selectMission } = useSelectedMission(missions);
  // The tools an agent can be allowed: every enabled tool on a tool server (not the knowledge base's),
  // for AgentEditor's tool-access picker and preview.
  const { servers: mcpServers } = useMcpServers();
  const execTools = (mcpServers ?? []).filter((s) => !s.knowledgeBase).flatMap((s) => s.tools.filter((t) => t.enabled));
  const { theme, toggle: toggleTheme } = useTheme();
  const [activeView, setActiveView] = useState<AppView>("factory");
  // Every view a user has ever switched to stays mounted forever after - a view's own React state
  // (e.g. its filters, an in-flight NDJSON stream) would otherwise reset on every nav switch. Views
  // are lazily added on first visit rather than all mounted upfront, so switching to a view you've
  // never opened doesn't fire its data fetches for nothing.
  const [visitedViews, setVisitedViews] = useState<Set<AppView>>(() => new Set(["factory"]));
  const changeView = (view: AppView) => {
    setActiveView(view);
    setVisitedViews((prev) => (prev.has(view) ? prev : new Set(prev).add(view)));
  };
  // undefined = editor closed, null = create mode, an agent/mission = edit mode.
  const [editingAgent, setEditingAgent] = useState<AgentWithStatus | null | undefined>(undefined);
  const [editingMission, setEditingMission] = useState<Mission | null | undefined>(undefined);
  // A target another view asked to scan; `at` makes asking twice for the same target count.
  const [scanRequest, setScanRequest] = useState<{ target: string; at: number } | null>(null);
  // One event stream for the selected mission; every mission-scoped hook refreshes from it.
  useMissionEventStream(mission?.id ?? null);
  useRefreshOnChange(mission?.id ?? null, ["mission"], refreshMissions);

  const ollamaStatus = modelsError ? "unavailable" : modelsLoading ? "unknown" : "connected";

  const handleSaveMission = async (id: string | null, patch: Partial<Mission>) => {
    if (id) {
      await updateMission(id, patch);
      return;
    }
    const { name = "", notes = "", ...fields } = patch;
    selectMission((await createMission(name, notes, fields)).id);
  };

  // Each view gets its own boundary, so one view's render error leaves the others (and the sidebar) working.
  const view = (name: AppView, content: ReactNode) =>
    visitedViews.has(name) && (
      <div className={cn("h-full", activeView !== name && "hidden")}>
        <ErrorBoundary resetKey={mission?.id}>{content}</ErrorBoundary>
      </div>
    );

  const nav = useMemo<AppNav>(
    () => ({
      openView: changeView,
      newMission: () => setEditingMission(null),
      editMission: setEditingMission,
      scanTarget: (target: string) => {
        setScanRequest({ target, at: Date.now() });
        changeView("tools");
      },
    }),
    // changeView only calls state setters, so it never needs to be re-captured.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <AppNavContext.Provider value={nav}>
      <AppShell
        sidebar={
          <Sidebar
            activeView={activeView}
            onChangeView={changeView}
            ollamaStatus={ollamaStatus}
            missionSwitcher={
              <MissionSwitcher
                missions={missions}
                selected={mission}
                loading={missionsLoading}
                error={missionsError}
                onSelect={selectMission}
                onNew={() => setEditingMission(null)}
                onEdit={setEditingMission}
              />
            }
          />
        }
        topBar={<TopBar activeView={activeView} theme={theme} onToggleTheme={toggleTheme} />}
        center={
          <>
            {view(
              "factory",
              <FactoryDashboard
                agents={agents}
                mission={mission}
                active={activeView === "factory"}
                onMissionsChanged={refreshMissions}
                onOpenView={changeView}
              />,
            )}
            {view("workorders", <WorkOrdersView mission={mission} agents={agents} active={activeView === "workorders"} />)}
            {view("assets", <AssetsView mission={mission} agents={agents} active={activeView === "assets"} />)}
            {view("findings", <FindingsView mission={mission} active={activeView === "findings"} />)}
            {view("reports", <ReportsView mission={mission} active={activeView === "reports"} />)}
            {view(
              "agents",
              <AgentsView
                agents={agents}
                loading={agentsLoading}
                error={agentsError}
                warnings={agentWarnings}
                execTools={execTools}
                onRefresh={refreshAgents}
                onCreateAgent={() => setEditingAgent(null)}
                onEditAgent={setEditingAgent}
              />,
            )}
            {view("tools", <ToolsView agents={agents} mission={mission} active={activeView === "tools"} scanRequest={scanRequest} />)}
          </>
        }
      />

      <AgentEditor
        open={editingAgent !== undefined}
        agent={editingAgent ?? null}
        models={models}
        execTools={execTools}
        onSave={(id, agent) => (id ? updateAgent(id, agent) : createAgent(agent))}
        onDelete={removeAgent}
        onClose={() => setEditingAgent(undefined)}
      />

      <MissionEditor
        open={editingMission !== undefined}
        mission={editingMission ?? null}
        onSave={handleSaveMission}
        onDelete={removeMission}
        onClose={() => setEditingMission(undefined)}
      />
    </AppNavContext.Provider>
  );
}

export default App;
