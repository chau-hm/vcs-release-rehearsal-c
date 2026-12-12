// Main CI run identity is also required by release jobs that do not qualify candidates.
export const REPO = 'chau-hm/vcs-release-rehearsal-c';

export function verifyRun(run, { id, attempt, source, path, event, workflowId }) {
  if (String(run.id) !== id || run.run_attempt !== Number(attempt) || run.path !== path || run.workflow_id !== workflowId ||
      run.event !== event || run.status !== 'completed' || run.conclusion !== 'success' || run.head_sha !== source ||
      run.head_branch !== 'main' || [run.repository, run.head_repository].some(repository => repository?.full_name !== REPO || repository.id !== 1493477695 || repository.owner?.id !== 26915666)) throw new Error(`INELIGIBLE:Untrusted run: ${id} attempt ${attempt}`);
}
