const LOCAL_DASHBOARD_HOSTS = new Set(['127.0.0.1', 'localhost']);

export function isLocalDashboardHost(hostHeader, port) {
  try {
    const parsed = new URL(\`http://\${String(hostHeader ?? '')}\`);
    return (
      LOCAL_DASHBOARD_HOSTS.has(parsed.hostname.toLowerCase())
      && parsed.port === String(port)
      && !parsed.username
      && !parsed.password
      && parsed.pathname === '/'
      && !parsed.search
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

export function isLocalDashboardOrigin(origin, port) {
  try {
    const parsed = new URL(String(origin ?? ''));
    return (
      parsed.protocol === 'http:'
      && LOCAL_DASHBOARD_HOSTS.has(parsed.hostname.toLowerCase())
      && parsed.port === String(port)
      && !parsed.username
      && !parsed.password
      && parsed.pathname === '/'
      && !parsed.search
      && !parsed.hash
    );
  } catch {
    return false;
  }
}
