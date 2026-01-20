export const TABBER_YJS_ROOT_DOC_NAME = "root";

export const TABBER_YJS_ROOT_WORKSPACES_MAP_KEY = "workspaces";

export const TABBER_YJS_WORKSPACE_GROUPS_MAP_KEY = "groups";
export const TABBER_YJS_WORKSPACE_TABS_MAP_KEY = "tabs";
export const TABBER_YJS_WORKSPACE_GROUP_TABS_MAP_KEY = "groupTabs";

export function tabberWorkspaceDocName(workspaceId: string): string {
  return `ws-${workspaceId}`;
}

export function parseTabberWorkspaceDocName(docName: string): string | null {
  if (!docName.startsWith("ws-")) return null;
  const workspaceId = docName.slice("ws-".length);
  return workspaceId || null;
}

