const isLocal = () => {
  const host = globalThis.location?.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
};

export function timingEnabled() {
  const search = globalThis.location?.search || '';
  return isLocal() || new URLSearchParams(search).get('debugTiming') === '1';
}

export function timingMark(name) {
  if (!timingEnabled() || typeof globalThis.performance?.now !== 'function') return null;
  const at = globalThis.performance.now();
  const trace = globalThis.__sandJarTiming ??= [];
  trace.push({ name, at });
  if (trace.length > 200) trace.splice(0, trace.length - 200);
  console.debug(`[sand-jar timing] ${name} ${at.toFixed(1)}ms`);
  return at;
}
