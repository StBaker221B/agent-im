// Who may mutate/dispatch a task. Visibility is checked separately.

export function canManageTask({ user, task, agent = null, room = null, authEnabled = true } = {}) {
  if (!authEnabled) return true;
  if (!user || !task) return false;
  if (user.role === "admin") return true;
  if (task.createdBy && task.createdBy === user.id) return true;
  if (agent?.ownerId && agent.ownerId === user.id) return true;
  if (room?.ownerId && room.ownerId === user.id) return true;
  return false;
}
