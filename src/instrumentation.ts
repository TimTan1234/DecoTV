export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.TVBOX_BRIDGE_URL) {
    const { startManagedApply } = await import('./lib/tvbox/bridge-managed');
    startManagedApply();
  }
}
