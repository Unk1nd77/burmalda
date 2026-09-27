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

export function createTurnstile(container, status, { onChange = () => {} } = {}) {
  let prepared, slot = null;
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
  const message = (text) => { status.textContent = text; onChange(); };
  const clearToken = (current) => {
    current.token = null;
    clearTimeout(current.expiryTimer);
  };
  const remove = (current) => {
    if (slot !== current) return;
    slot = null; // Ignore callbacks from a removed widget, including late successes.
    clearToken(current);
    clearTimeout(current.waitTimer);
    try { if (current.widget != null) current.sdk.remove(current.widget); }
    catch { /* SDK cleanup must not lock the throw button. */ }
    container.replaceChildren();
  };
  const rejectWaiter = (current, error) => {
    const waiter = current.waiter;
    current.waiter = null;
    clearTimeout(current.waitTimer);
    waiter?.reject(error);
  };
  const consume = (current) => {
    const token = current.token;
    remove(current); // Single use, even if auth, HTTP, or the response later fails.
    timingMark('challenge.consumed');
    message('');
    return token;
  };
  const invalidate = (current, event, text) => {
    if (slot !== current) return;
    clearToken(current);
    timingMark(`challenge.${event}`);
    message(text);
  };
  const prefetch = (requestId) => {
    if (slot?.requestId === requestId) return;
    if (slot) {
      rejectWaiter(slot, new Error('Проверка заменена. Повторите бросок.'));
      remove(slot);
    }
    const current = slot = { requestId, token: null, waiter: null };
    timingMark('challenge.start');
    message('Готовим проверку безопасности…');
    void prepare().then(({ sdk, sitekey }) => {
      if (slot !== current) return;
      current.sdk = sdk;
      current.widget = sdk.render(container, {
        sitekey, action: 'throw_grain', cData: requestId,
        appearance: 'interaction-only', theme: 'dark', size: 'flexible',
        retry: 'auto', 'refresh-expired': 'auto', 'refresh-timeout': 'auto', 'response-field': false,
        callback: (token) => {
          if (slot !== current || typeof token !== 'string' || !token) return;
          clearToken(current);
          current.token = token;
          current.issuedAt = Date.now();
          timingMark('challenge.ready');
          // Refresh before the five-minute server TTL; wall-clock checking below
          // also covers background tabs whose timers were throttled/suspended.
          current.expiryTimer = setTimeout(() => {
            invalidate(current, 'expired', 'Обновляем проверку безопасности…');
            if (slot === current) { remove(current); prefetch(requestId); }
          }, 240000);
          if (current.waiter) {
            const waiter = current.waiter;
            current.waiter = null;
            waiter.resolve(consume(current));
          } else message('Проверка пройдена · можно бросать');
        },
        'error-callback': () => {
          invalidate(current, 'error', 'Проверка временно недоступна. Автоматически повторяем…');
          // Leave the widget mounted so the SDK can perform its automatic retry.
          if (slot === current) rejectWaiter(current, new Error('Проверка временно недоступна. Попробуйте ещё раз.'));
          onChange();
          return true;
        },
        'expired-callback': () => invalidate(current, 'expired', 'Обновляем проверку безопасности…'),
        'timeout-callback': () => invalidate(current, 'timeout', 'Время проверки истекло. Автоматически повторяем…'),
        'unsupported-callback': () => {
          if (slot !== current) return;
          const error = new Error('Браузер не поддерживает проверку безопасности. Попробуйте другой браузер.');
          rejectWaiter(current, error);
          remove(current);
          message(error.message);
        },
        'before-interactive-callback': () => {
          if (slot === current) message('Подтвердите, что вы человек, чтобы бросить песчинку.');
        },
      });
    }).catch((error) => {
      if (slot !== current) return;
      rejectWaiter(current, error);
      remove(current);
      timingMark('challenge.error');
      message(error.message);
    });
  };
  return {
    prefetch,
    get waiting() { return Boolean(slot?.waiter); },
    suspend() {
      if (!slot) return;
      rejectWaiter(slot, new Error('Нет связи. Проверим безопасность после подключения.'));
      remove(slot);
      message('Нет связи · проверка продолжится после подключения');
    },
    getToken(requestId) {
      // The same UUID may be retried, but never the token used by its last attempt.
      if (slot?.waiter) return Promise.reject(new Error('Проверка уже выполняется.'));
      if (slot?.token && Date.now() - slot.issuedAt >= 240000) remove(slot);
      prefetch(requestId);
      const current = slot;
      if (current.token) return Promise.resolve(consume(current));
      return new Promise((resolve, reject) => {
        current.waiter = { resolve, reject };
        current.waitTimer = setTimeout(() => {
          if (slot !== current) return;
          rejectWaiter(current, new Error('Проверка заняла слишком много времени. Повторите бросок.'));
          remove(current);
          timingMark('challenge.wait-timeout');
          message('Проверка не завершена. Попробуйте ещё раз.');
        }, 60000);
        message('Проверяем безопасность…');
      });
    },
  };
}
