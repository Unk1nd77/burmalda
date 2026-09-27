import { timingMark } from './timing.js';

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
const TOKEN_MAX_AGE_MS = 4 * 60 * 1000;
let sdkPromise;

function loadSdk() {
  if (globalThis.turnstile) return Promise.resolve(globalThis.turnstile);
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) { script.remove(); reject(error); }
        else resolve(globalThis.turnstile);
      };
      const timer = setTimeout(() => finish(new Error('Не удалось загрузить проверку безопасности.')), 10000);
      script.src = SCRIPT_URL;
      script.async = true;
      script.onload = () => {
        if (globalThis.turnstile) finish();
        else finish(new Error('Turnstile недоступен.'));
      };
      script.onerror = () => finish(new Error('Проверка безопасности заблокирована или нет связи.'));
      document.head.append(script);
    }).catch((error) => { sdkPromise = null; throw error; });
  }
  return sdkPromise;
}

export function createTurnstile(container, status) {
  let prepared;
  let slot = null;
  let widget = null;
  let renderingRequestId = null;

  const prepare = () => {
    prepared ??= (async () => {
      const response = await fetch('/api/client-config', { signal: AbortSignal.timeout(10000), cache: 'no-store' });
      if (!response.ok) throw new Error('Проверка безопасности ещё не настроена. Попробуйте позже.');
      const config = await response.json();
      if (typeof config.turnstile_site_key !== 'string' || !config.turnstile_site_key) {
        throw new Error('Не настроен ключ проверки безопасности.');
      }
      return { sdk: await loadSdk(), sitekey: config.turnstile_site_key };
    })().catch((error) => { prepared = null; throw error; });
    return prepared;
  };

  const clearWidget = (sdk) => {
    try { if (widget != null) sdk?.remove(widget); }
    catch { /* Third-party cleanup must not break the throw flow. */ }
    widget = null;
    renderingRequestId = null;
    container.replaceChildren();
  };

  const tokenFresh = (candidate) => Boolean(candidate?.token) &&
    Date.now() - candidate.tokenReadyAt < TOKEN_MAX_AGE_MS;

  const renderFor = async (candidate) => {
    const loaded = await prepare();
    if (candidate !== slot && candidate.background) return null;

    clearWidget(loaded.sdk);
    renderingRequestId = candidate.requestId;
    timingMark('turnstile.render-start');

    candidate.promise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, token) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(token);
      };
      const timer = setTimeout(() => finish(new Error('Проверка безопасности заняла слишком много времени.')), 120000);

      try {
        widget = loaded.sdk.render(container, {
          sitekey: loaded.sitekey,
          action: 'throw_grain',
          cData: candidate.requestId,
          appearance: 'interaction-only',
          theme: 'dark',
          size: 'flexible',
          retry: 'auto',
          'retry-interval': 2000,
          'refresh-expired': 'auto',
          'refresh-timeout': 'auto',
          'response-field': false,
          callback: (token) => finish(null, token),
          'error-callback': () => {
            status.textContent = 'Проверка временно не удалась · повторяем…';
          },
          'expired-callback': () => {
            status.textContent = 'Обновляем проверку безопасности…';
          },
          'timeout-callback': () => {
            status.textContent = 'Обновляем проверку безопасности…';
          },
          'unsupported-callback': () => finish(new Error('Проверка безопасности не поддерживается этим браузером.')),
          'before-interactive-callback': () => {
            status.textContent = 'Подтвердите, что вы человек, чтобы бросить песчинку.';
          },
        });
      } catch (error) {
        finish(error);
      }
    });

    try {
      const token = await candidate.promise;
      if (candidate !== slot && candidate.background) return token;
      candidate.token = token;
      candidate.tokenReadyAt = Date.now();
      timingMark('turnstile.token-ready');
      status.textContent = '';
      clearWidget(loaded.sdk);
      return token;
    } catch (error) {
      if (candidate === slot) slot = null;
      status.textContent = '';
      clearWidget(loaded.sdk);
      throw error;
    }
  };

  const ensureSlot = () => {
    if (slot && (tokenFresh(slot) || slot.promise)) return slot;
    slot = {
      requestId: crypto.randomUUID(),
      token: null,
      tokenReadyAt: 0,
      promise: null,
      background: true,
    };
    void renderFor(slot).catch(() => {});
    return slot;
  };

  const prime = async () => {
    const candidate = ensureSlot();
    if (tokenFresh(candidate)) return candidate.requestId;
    try { await candidate.promise; }
    catch { /* getToken will surface a concrete error if the user clicks. */ }
    return candidate.requestId;
  };

  const reserveRequestId = () => ensureSlot().requestId;

  const getToken = async (requestId) => {
    let candidate = slot?.requestId === requestId ? slot : null;

    if (candidate && tokenFresh(candidate)) {
      const token = candidate.token;
      slot = null;
      void prime();
      return token;
    }

    if (!candidate) {
      const loaded = await prepare();
      clearWidget(loaded.sdk);
      slot = null;
      candidate = {
        requestId,
        token: null,
        tokenReadyAt: 0,
        promise: null,
        background: false,
      };
      status.textContent = 'Проверяем безопасность…';
      try {
        const token = await renderFor(candidate);
        void prime();
        return token;
      } finally {
        status.textContent = '';
      }
    }

    status.textContent = candidate.token ? '' : 'Проверяем безопасность…';
    try {
      const token = tokenFresh(candidate) ? candidate.token : await candidate.promise;
      if (!token) throw new Error('Пустой ответ проверки безопасности.');
      if (slot === candidate) slot = null;
      void prime();
      return token;
    } finally {
      status.textContent = '';
    }
  };

  return {
    prepare,
    prime,
    reserveRequestId,
    getToken,
    debugState() {
      return {
        requestId: slot?.requestId ?? null,
        tokenReady: tokenFresh(slot),
        renderingRequestId,
      };
    },
  };
}
