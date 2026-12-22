const frame = document.getElementById('account');
const message = document.getElementById('message');
const provider = new URL(frame.dataset.url);
const expectedState = provider.searchParams.get('state');
const mobile = window.matchMedia('(max-width: 520px)');
if (mobile.matches) provider.searchParams.set('presentation', 'sheet');
let sending = false;
let timeout = setTimeout(() => { message.textContent = '登录窗口加载较慢，请重新加载登录。'; }, 16000);

window.addEventListener('message', async event => {
  if (event.origin !== provider.origin || event.source !== frame.contentWindow || event.data?.state !== expectedState) return;
  const { type, code, height } = event.data;
  if (type === 'ONETAP_READY') {
    clearTimeout(timeout);
    timeout = null;
    message.textContent = '请在认证中心确认登录';
    return;
  }
  if (type === 'ONETAP_RESIZE' && Number.isFinite(height)) {
    frame.height = Math.max(160, Math.min(740, height));
    return;
  }
  if (type !== 'ONETAP_CODE' || sending || typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return;
  sending = true;
  message.textContent = '正在验证账号';
  try {
    const response = await fetch('/auth/finish', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: expectedState, code }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '登录失败，请重新加载');
    location.replace(data.next);
  } catch (error) {
    frame.hidden = true;
    message.textContent = error.message || '登录失败，请重新加载';
  }
});
frame.src = provider.href;
