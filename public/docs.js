for (const btn of document.querySelectorAll('.copy-btn')) {
  btn.addEventListener('click', async () => {
    const targetId = btn.dataset.copyTarget;
    const text = targetId ? document.getElementById(targetId)?.textContent : btn.dataset.copy;
    if (!text) return;
    const prev = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '已复制';
    } catch {
      btn.textContent = '复制失败';
    }
    setTimeout(() => { btn.textContent = prev; }, 1600);
  });
}

const form = document.getElementById('gen-form');
const output = document.getElementById('gen-output');

function updateSnippet() {
  if (!form || !output) return;
  const pool = (form.elements.pool.value.trim() || 'default').replace(/[^a-z0-9_-]/gi, '');
  const key = form.elements.key.value.trim() || 'media/sample.webp';
  const size = Math.max(0, Number.parseInt(form.elements.size.value, 10) || 0);
  const ctype = form.elements.ctype.value.trim();
  const payload = { logicalKey: key };
  if (size > 0) payload.sizeBytes = size;
  if (ctype) payload.contentType = ctype;
  const origin = location.origin;
  const encodedPath = key.split('/').map(encodeURIComponent).join('/');
  output.textContent = [
    `# 1) 申请自动调度 PUT 链接`,
    `curl -sS -X POST "${origin}/v1/pools/${pool}/put-url" \\`,
    `  -H "Authorization: Bearer r2k_your_api_key" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${JSON.stringify(payload)}'`,
    ``,
    `# 2) 读取对象（若池开启公开读取，前置 CDN 可自动缓存加速）`,
    `curl -I "${origin}/o/${pool}/${encodedPath}"`,
    ``,
    `# 3) 删除对象并释放空间`,
    `curl -sS -X DELETE "${origin}/v1/pools/${pool}/objects?logicalKey=${encodeURIComponent(key)}" \\`,
    `  -H "Authorization: Bearer r2k_your_api_key"`,
  ].join('\n');
}

if (form) {
  form.addEventListener('input', updateSnippet);
  updateSnippet();
}
