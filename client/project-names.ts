interface ProjectName {
  projectKey?: string | null;
  projectCustomName?: string | null;
}

export function needsPeerName(project: ProjectName) {
  return !project.projectCustomName && project.projectKey?.startsWith("remote:");
}

export function projectLabels(
  local: readonly (ProjectName & { projectId: string; projectDisplayName: string })[],
  peers: readonly ProjectName[],
) {
  const names = new Map<string, Set<string>>();
  for (const { projectKey, projectCustomName } of peers) {
    if (!projectKey || !projectCustomName) continue;
    const values = names.get(projectKey) ?? new Set<string>();
    names.set(projectKey, values.add(projectCustomName));
  }
  return new Map(local.map((project) => {
    const shared = needsPeerName(project) && project.projectKey ? names.get(project.projectKey) : undefined;
    const alias = shared?.size === 1 ? [...shared][0] : undefined;
    return [project.projectId, project.projectCustomName || alias || project.projectDisplayName];
  }));
}
