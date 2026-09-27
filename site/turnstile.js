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
  let activeCandidate = null;
  let renderingRequestId = null;

  const prepare = () => {
    prepared ??= (async () => {
      const response = await fetch('/api/client-config', {
        signal: AbortSignal.timeout(10000),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Проверка безопасности ещё не настроена. Попробуйте позже.');
      const config = await response.json();
      if (typeof config.turnstile_site_key !== 'string' || !config.turnstile_site_key) {
        throw new Error('Не настроен ключ проверки безопасности.');
      }
      return { sdk: await loadSdk(), sitekey: config.turnstile_site_key };
    })().catch((error) => {
      prepared = null;
      throw error;
    });
    return prepared;
  };

  const tokenFresh = (candidate) => Boolean(candidate?.token) &&
    Date.now() - candidate.tokenReadyAt < TOKEN_MAX_AGE_MS;

  const cancelledError = () => {
    const error = new Error('Проверка безопасности была заменена более новым запросом.');
    error.name = 'AbortError';
    return error;
  };

  const removeWidget = (candidate) => {
    if (!candidate) return;
    try {
      if (candidate.widget != null) candidate.sdk?.remove(candidate.widget);
    } catch {
      // Third-party cleanup must not break the throw flow.
    }
    candidate.widget = null;
    if (activeCandidate === candidate) {
      activeCandidate = null;
      renderingRequestId = null;
      container.replaceChildren();
      status.textContent = '';
    }
  };

  const cancelCandidate = (candidate) => {
    if (!candidate || candidate.settled) return;
    candidate.cancelled = true;
    candidate.cancel?.(cancelledError());
    removeWidget(candidate);
  };

  const runChallenge = async (candidate) => {
    try {
      const loaded = await prepare();
      candidate.sdk = loaded.sdk;

      if (candidate.cancelled || (candidate.background && slot !== candidate)) {
        throw cancelledError();
      }

      if (activeCandidate && activeCandidate !== candidate) cancelCandidate(activeCandidate);
      activeCandidate = candidate;
      renderingRequestId = candidate.requestId;
      timingMark('turnstile.render-start');

      const token = await new Promise((resolve, reject) => {
        let finished = false;
        const finish = (error, value) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        };
        candidate.cancel = (error) => finish(error || cancelledError());
        const timer = setTimeout(
          () => finish(new Error('Проверка безопасности заняла слишком много времени.')),
          120000,
        );

        try {
          candidate.widget = loaded.sdk.render(container, {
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
            callback: (value) => finish(null, value),
            'error-callback': () => {
              status.textContent = 'Проверка временно не удалась · повторяем…';
            },
            'expired-callback': () => {
              status.textContent = 'Обновляем проверку безопасности…';
            },
            'timeout-callback': () => {
              status.textContent = 'Обновляем проверку безопасности…';
            },
            'unsupported-callback': () => {
              finish(new Error('Проверка безопасности не поддерживается этим браузером.'));
            },
            'before-interactive-callback': () => {
              status.textContent = 'Подтвердите, что вы человек, чтобы бросить песчинку.';
            },
          });
        } catch (error) {
          finish(error);
        }
      });

      if (typeof token !== 'string' || !token.length) {
        throw new Error('Пустой ответ проверки безопасности.');
      }
      candidate.token = token;
      candidate.tokenReadyAt = Date.now();
      timingMark('turnstile.token-ready');
      return token;
    } catch (error) {
      candidate.error = error;
      throw error;
    } finally {
      candidate.cancel = null;
      candidate.settled = true;
      removeWidget(candidate);
    }
  };

  const createCandidate = (requestId, background) => {
    const candidate = {
      requestId,
      background,
      token: null,
      tokenReadyAt: 0,
      promise: null,
      settled: false,
      error: null,
      cancelled: false,
      cancel: null,
      sdk: null,
      widget: null,
    };
    candidate.promise = runChallenge(candidate);
    return candidate;
  };

  const ensureSlot = () => {
    if (slot && (tokenFresh(slot) || !slot.settled)) return slot;
    if (slot) cancelCandidate(slot);

    const candidate = createCandidate(crypto.randomUUID(), true);
    slot = candidate;
    void candidate.promise.catch(() => {
      if (slot === candidate) slot = null;
    });
    return candidate;
  };

  const prime = async () => {
    const candidate = ensureSlot();
    if (!tokenFresh(candidate)) {
      try {
        await candidate.promise;
      } catch {
        // Background preparation is best-effort. A click retries and surfaces
        // the concrete failure without blocking read-only visitors.
      }
    }
    return candidate.requestId;
  };

  const reserveRequestId = () => ensureSlot().requestId;

  const consume = (candidate, token) => {
    if (slot === candidate) slot = null;
    void prime();
    return token;
  };

  const getToken = async (requestId) => {
    let candidate = slot?.requestId === requestId ? slot : null;

    if (candidate && tokenFresh(candidate)) {
      return consume(candidate, candidate.token);
    }

    if (candidate && !candidate.settled) {
      status.textContent = 'Проверяем безопасность…';
      try {
        const token = await candidate.promise;
        return consume(candidate, token);
      } finally {
        status.textContent = '';
      }
    }

    if (candidate?.error) {
      if (slot === candidate) slot = null;
      throw candidate.error;
    }

    // Ambiguous retries deliberately keep the DB request UUID but must use a
    // fresh single-use Turnstile token. Discard any prefetched next-request
    // challenge before rendering the retry-bound challenge.
    if (slot) {
      cancelCandidate(slot);
      slot = null;
    }

    candidate = createCandidate(requestId, false);
    status.textContent = 'Проверяем безопасность…';
    try {
      const token = await candidate.promise;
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
