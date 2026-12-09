const ONLINE_WINDOW_MS = 90 * 1000; // 90 seconds active window

const userPresenceMap = new Map();

export const markUserOnline = (userId, role = 'EMPLOYEE') => {
  if (!userId) return;
  userPresenceMap.set(userId, {
    lastSeenAt: Date.now(),
    role: String(role || 'EMPLOYEE').toUpperCase(),
  });
};

export const markUserOffline = (userId) => {
  if (!userId) return;
  userPresenceMap.delete(userId);
};

export const isUserOnline = (userId) => {
  if (!userId) return false;
  const entry = userPresenceMap.get(userId);
  if (!entry) return false;
  return Date.now() - entry.lastSeenAt <= ONLINE_WINDOW_MS;
};

export const getUserLastSeen = (userId) => {
  if (!userId) return null;
  const entry = userPresenceMap.get(userId);
  return entry ? new Date(entry.lastSeenAt).toISOString() : null;
};

export const isAnyAdminOnline = () => {
  const now = Date.now();
  for (const entry of userPresenceMap.values()) {
    if (entry.role === 'ADMIN' && now - entry.lastSeenAt <= ONLINE_WINDOW_MS) {
      return true;
    }
  }
  return false;
};
