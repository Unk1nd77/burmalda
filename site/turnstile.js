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

export function createTurnstile(container, status) {
  let prepared, active = false;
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
  return {
    prepare,
    async getToken(requestId) {
      if (active) throw new Error('Проверка уже выполняется.');
      active = true;
      status.textContent = 'Проверяем безопасность…';
      let sdk, widget;
      try {
        const loaded = await prepare();
        sdk = loaded.sdk;
        return await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (error, token) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) reject(error);
            else if (typeof token === 'string' && token.length) resolve(token);
            else reject(new Error('Пустой ответ проверки безопасности.'));
          };
          const fail = () => { finish(new Error('Проверка не пройдена или устарела. Нажмите бросок ещё раз.')); return true; };
          const timer = setTimeout(fail, 60000);
          try {
            widget = sdk.render(container, {
              sitekey: loaded.sitekey, action: 'throw_grain', cData: requestId,
              appearance: 'interaction-only', theme: 'dark', size: 'flexible',
              retry: 'never', 'refresh-expired': 'never', 'refresh-timeout': 'never', 'response-field': false,
              callback: (token) => finish(null, token), 'error-callback': fail,
              'expired-callback': fail, 'timeout-callback': fail, 'unsupported-callback': fail,
              'before-interactive-callback': () => { status.textContent = 'Подтвердите, что вы человек, чтобы бросить песчинку.'; },
            });
          } catch (error) { finish(error); }
        });
      } finally {
        try { if (widget != null) sdk.remove(widget); }
        catch { /* A third-party cleanup failure must not leave the button locked. */ }
        container.replaceChildren();
        status.textContent = '';
        active = false;
      }
    },
  };
}
