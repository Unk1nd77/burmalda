import { timingMark } from './timing.js';

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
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
        // onload runs after this async script has executed. The real SDK rejects
        // ready() for async/defer loading; it is only for synchronously loaded SDKs.
        if (globalThis.turnstile) finish();
        else finish(new Error('Turnstile недоступен.'));
      };
      script.onerror = () => finish(new Error('Проверка безопасности заблокирована или нет связи.'));
      document.head.append(script);
    }).catch((error) => { sdkPromise = null; throw error; });
  }
  return sdkPromise;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function createTurnstile(container, status) {
  let prepared;
  let current = null;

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

  const removeState = (state, { clearStatus = true } = {}) => {
    if (!state) return;
    try {
      if (state.widget != null && state.sdk) state.sdk.remove(state.widget);
    } catch {
      // Third-party cleanup must not break the next throw.
    }
    if (current === state) current = null;
    container.replaceChildren();
    if (clearStatus) status.textContent = '';
  };

  const ensure = (requestId) => {
    if (current?.requestId === requestId) return current;

    removeState(current);
    const state = {
      requestId,
      sdk: null,
      widget: null,
      token: null,
      wait: deferred(),
      failed: false,
    };
    current = state;
    timingMark('turnstile.prefetch-start');

    state.start = (async () => {
      const loaded = await prepare();
      if (current !== state) return;
      state.sdk = loaded.sdk;

      const resetWait = () => {
        if (!state.token) state.wait = deferred();
      };
      const fatal = (message) => {
        if (state.failed) return;
        state.failed = true;
        const error = new Error(message);
        state.wait.reject(error);
        removeState(state, { clearStatus: false });
        status.textContent = message;
      };

      try {
        state.widget = loaded.sdk.render(container, {
          sitekey: loaded.sitekey,
          action: 'throw_grain',
          cData: requestId,
          appearance: 'interaction-only',
          theme: 'dark',
          size: 'flexible',
          retry: 'auto',
          'retry-interval': 1000,
          'refresh-expired': 'auto',
          'refresh-timeout': 'auto',
          'response-field': false,
          callback: (token) => {
            if (current !== state || state.failed) return;
            state.token = token;
            timingMark('turnstile.token-ready');
            status.textContent = '';
            state.wait.resolve(token);
          },
          'error-callback': () => {
            if (current !== state || state.failed) return;
            state.token = null;
            resetWait();
            status.textContent = 'Проверка временно не прошла · повторяем автоматически…';
          },
          'expired-callback': () => {
            if (current !== state || state.failed) return;
            state.token = null;
            resetWait();
            status.textContent = 'Обновляем проверку безопасности…';
          },
          'timeout-callback': () => {
            if (current !== state || state.failed) return;
            state.token = null;
            resetWait();
            status.textContent = 'Проверка истекла · запускаем ещё раз…';
          },
          'unsupported-callback': () => fatal('Этот браузер не поддерживает проверку безопасности.'),
          'before-interactive-callback': () => {
            if (current === state) status.textContent = 'Подтвердите, что вы человек, чтобы бросить песчинку.';
          },
          'after-interactive-callback': () => {
            if (current === state && state.token == null) status.textContent = 'Завершаем проверку безопасности…';
          },
        });
      } catch (error) {
        fatal(error?.message || 'Не удалось запустить проверку безопасности.');
      }
    })().catch((error) => {
      if (current === state) {
        state.failed = true;
        state.wait.reject(error);
        removeState(state, { clearStatus: false });
        status.textContent = error.message || 'Проверка безопасности недоступна.';
      }
    });

    // Background preparation should never create an unhandled rejection.
    state.start.catch(() => {});
    state.wait.promise.catch(() => {});
    return state;
  };

  const prepareToken = (requestId) => {
    const state = ensure(requestId);
    return state.wait.promise;
  };

  const getToken = async (requestId) => {
    const state = ensure(requestId);
    if (state.failed) throw new Error('Проверка безопасности недоступна.');
    const token = state.token || await state.wait.promise;
    if (current !== state || state.requestId !== requestId || typeof token !== 'string' || !token) {
      throw new Error('Проверка безопасности устарела. Повторите бросок.');
    }

    // Siteverify tokens are single-use. Consume this widget/token pair now;
    // a fresh widget is prefetched for the next request (or same UUID replay).
    state.token = null;
    timingMark('turnstile.token-consumed');
    removeState(state);
    return token;
  };

  return { prepare, prepareToken, getToken };
}
