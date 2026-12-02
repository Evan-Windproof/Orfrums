let scriptReady;

function turnstileScript() {
  if (scriptReady) return scriptReady;
  scriptReady = new Promise((resolve,reject)=>{
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    const timeout = setTimeout(()=>script.onerror(),10000);
    script.onload = () => {
      clearTimeout(timeout);
      resolve(window.turnstile);
    };
    script.onerror = () => {
      clearTimeout(timeout);
      script.remove();
      scriptReady = undefined;
      reject(new Error('verification_unavailable'));
    };
    document.head.append(script);
  });
  return scriptReady;
}

export async function verifySubmission(form, action, language, loadSettings) {
  const config = await loadSettings();
  if (!config.required) return undefined;
  if (!config.siteKey) throw new Error('verification_unavailable');
  const turnstile = await turnstileScript();
  if (!turnstile) throw new Error('verification_unavailable');
  const target = document.createElement('div');
  form.append(target);
  let widget;
  let timeout;
  try {
    return await new Promise((resolve,reject)=>{
      const failed = () => reject(new Error('verification_failed'));
      timeout = setTimeout(failed,120000);
      widget = turnstile.render(target,{
        sitekey:config.siteKey, action, language, appearance:'interaction-only',
        callback:resolve, 'error-callback':failed, 'expired-callback':failed, 'timeout-callback':failed,
      });
    });
  } finally {
    clearTimeout(timeout);
    if (widget != null) turnstile.remove(widget);
    target.remove();
  }
}
